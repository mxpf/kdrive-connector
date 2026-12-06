# Technical reference

Setup, checks and maintenance details. Start with the [overview](README.md) for a plain-language explanation.

---

# Synthetic OCR acceptance set

`generate.py` creates fifteen **fabricated** one-page PDFs plus a manifest of known
text and form values: scan, rotated scan, mixed raster/text, 7-point small print,
German/French text, interactive form, AES-256 encrypted scan, two independent
image-rotated scans, and a small-text region on an off-white background. It does
not read user documents. Checkbox variants cover reversed states, all-empty,
all-checked, a flattened scan and deliberately inconsistent raw storage. Generated files are test intermediates, kept outside Git.

Use a Python environment containing ReportLab, Pillow and pypdf[crypto], plus
Poppler `pdftoppm` for independently rasterizing the flattened form:

```sh
python3 test/fixtures/ocr/generate.py /tmp/kdrive-synthetic-ocr-acceptance
node --import tsx scripts/validate-pdf-ocr.ts --fixtures /tmp/kdrive-synthetic-ocr-acceptance
```

The default runner performs local extraction/rendering only. It compares stored
form values, records hashes and writes connector-rendered PNGs for inspection.
`prepared_without_ocr` is not an OCR pass.

Live mode is separate and requires explicit authorization, a signed-in Wrangler
session with Workers AI access, and independent confirmation that the chosen
account remains on Workers Free. No account plan or deployment is changed.

```sh
node --import tsx scripts/validate-pdf-ocr.ts \
  --fixtures /tmp/kdrive-synthetic-ocr-acceptance \
  --live --free-plan-verified --account ACCOUNT_ID
```

The runner sends at most fifteen synthetic page images directly to Cloudflare's
Workers AI REST API using the production renderer and model adapter. It stops
at the first access/contract failure and never retries automatically. Credentials
are obtained from Wrangler into memory and are not written to the report.

Review `live-report.json` against the manifest and page images. Phrase checks
ignore case and normalize Unicode, whitespace and Markdown emphasis; manually
check punctuation, amounts and checkbox meaning. Missing expected text, including selected/unselected form
marks, makes the runner exit nonzero. A matching phrase does not prove absence of
hallucinations or completeness. Provider timing/usage is recorded when returned.
This does not test production Worker CPU/memory, account quota exhaustion, a live kDrive upload or
the actual ChatGPT conversation. Those remain distinct acceptance gates.

Initial local execution found a single-choice field mismatch: PDF.js returned
`Business` in the form tree and `["Business"]` in the widget. Comparison now
normalizes these equivalent choice representations while preserving the returned
selection array. Different values still produce review warnings.

Live testing on 2026-10-13 verified the nested model response envelope and exposed
accuracy failures for rotated text, small print and visual form marks. The
[recorded report](../../../docs/evidence/ocr-live-2026-10-13.md) includes the
original responses; the original form status only checked labels, so it is not
a checkbox-accuracy pass. The updated regression replays those responses offline
and rejects all three cases. OCR remains disabled and undeployed.

The follow-up adds conservative white-margin removal and explicit rotation/region
options. Region coordinates use fractions of the displayed page before clockwise
correction; generated fixture options are included in the report. Regenerate the
set to get all fifteen cases. The runner rejects incomplete manifests.

Use `--case forms` (or another exact fixture name) for a bounded diagnostic; its
report is `live-forms.json`, and its `scope` identifies the subset. A subset pass
is not full-suite acceptance. The default still runs all fifteen once, without
retries. Reports include the production transcription prompt for reproducibility.

[Final follow-up evidence](../../../docs/evidence/ocr-preprocessing-2026-10-13.md)
matched nine cases, including corrected orientations and small print. General
visual form marks remained a failed release gate for that revision. Local replay
tests retain that failure; they do not turn it into a live accuracy pass.

The current model is Qwen 3.8 27B, using one bounded vision call per case.
[Checkbox follow-up](../../../docs/evidence/ocr-checkbox-2026-10-13.md) records
all fifteen cases passing in the final live run, plus earlier timeout failures.
Checkbox parser states must have explicit source/review markers;
text/choice fields must remain consistent stored values. For `forms-stale`,
pypdf independently checks raw `/V`, while the connector warns that its checkbox
states are normalized from `/AS`. A successful visual transcription must follow
the rendered marks, not substitute the raw values or parser output.

## Dense-page timeout regression

`generate_dense.py /absolute/output/directory` creates a separate image-only
page with 48 fabricated rows and over 4,700 expected characters. It accepts no
source PDF and does not change the original 15-case manifest. This covers a
longer transcription than the short recognition fixtures.

From `remote/`, the explicitly opted-in real-binding check is:

```sh
KDRIVE_TEST_PYTHON=/path/to/python node scripts/validate-ocr-jobs.mjs \
  --live --free-plan-verified --account YOUR_ACCOUNT_ID --report /path/to/report.json
```

Verify Workers Free before using that flag. It generates the page locally,
uses a temporary AI development proxy, makes one model call, polls the local
Durable Object, and checks every row and the file checksum. It does not deploy,
access kDrive, upload a PDF or retry inference. Reports contain synthetic-only
metrics and any missing synthetic lines. CI uses mocked inference instead;
`remote/test-http/pdf-jobs.test.mjs` waits over 45 seconds between independent
requests and checks timeout cancellation, session isolation and recovery.
