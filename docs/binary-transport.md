# Binary transport implementation notes

The remote MCP binary tools and the local direct-transfer CLI share the kDrive
client but use different transfer paths and limits. Keep Cloudflare Free; use
the local CLI for large files available on the local computer.

| Path | File bytes pass through | Size ceiling | Transfer deadline |
| --- | --- | --- | --- |
| Remote MCP binary tools | Cloudflare Worker | 100 MiB by default | 120 seconds |
| Local signed-reference helper | Cloudflare Worker, then local file | Remote export limit | Subject to the remote deadline and CPU allowance |
| Local `kdrive-transfer` CLI | Direct kDrive connection | 1 GiB | 30 minutes including credential loading |

These are configured bounds, not verified reliable maxima. Remote 99 MiB
download-backs failed with `exceededCpu`; one local 269 MB round trip passed.
See the [dated acceptance record](binary-interop-acceptance.md) and
[local transfer guide](local-transfer.md) for evidence and prerequisites.

## Contracts and sources

- Native upload schema: [OpenAI file inputs](https://developers.openai.com/plugins/reference#define-file-inputs). `download_url` and `file_id` are required; `mime_type` and `file_name` are declared but optional. `_meta["openai/fileParams"]` names the top-level `file_ref` field.
- [Infomaniak upload-session start](https://developer.infomaniak.com/docs/api/post/3/drive/%7Bdrive_id%7D/upload/session/start), [chunk](https://developer.infomaniak.com/docs/api/post/3/drive/%7Bdrive_id%7D/upload/session/%7Bsession_token%7D/chunk), [finish](https://developer.infomaniak.com/docs/api/post/3/drive/%7Bdrive_id%7D/upload/session/%7Bsession_token%7D/finish), and [cancel](https://developer.infomaniak.com/docs/api/delete/3/drive/%7Bdrive_id%7D/upload/session/%7Bsession_token%7D).
- [Version list](https://developer.infomaniak.com/docs/api/get/3/drive/%7Bdrive_id%7D/files/%7Bfile_id%7D/versions) and [version-specific download](https://developer.infomaniak.com/docs/api/get/2/drive/%7Bdrive_id%7D/files/%7Bfile_id%7D/versions/%7Bversion_id%7D/download).

## Upload

The host supplies a native reference or caller supplies a trusted HTTPS asset URL. The server resolves the destination folder (never implicitly creates it), fetches the source once, obtains the expected length, and starts a `conflict=error` session. An origin-only provider `upload_url` is completed with `/3/drive/{drive_id}/upload/session/{session_token}/chunk`; a full URL is accepted only if it already matches that exact route. Unexpected paths, queries and fragments are rejected. It reads with backpressure into one 4 MiB upload buffer, hashes the whole stream incrementally, and sends numbered chunks with individual SHA-256 checksums. It calls finish only after EOF, exact byte-length validation, and optional whole-file SHA-256 validation, requesting only the supported `path` expansion. The final metadata includes the provider ETag when returned (`resolved_version: null` explicitly means unavailable), size, digest and Open in kDrive link.

No source ref, URL credentials, or source bytes are persisted by the connector. Infomaniak holds uncommitted chunks. Failures before finish attempt session cancellation; the provider expires unfinished sessions after four hours if cancellation fails. A timeout during finish has an ambiguous outcome: do not blindly retry or delete the destination. Inspect it first. New binary session POSTs are not automatically replayed after a 401. Upload requests use manual redirect mode and reject non-2xx responses without following redirects; the project's workerd runtime rejects `redirect: "error"` before sending a request. A Worker regression test reproduces this and verifies fail-closed HTTP 302 handling. Existing overwrite/move/rename/trash safety protocols are unchanged.

Length must be known from Content-Length or `expected_size`; compressed HTTP source bodies and partial HTTP responses are rejected. `expected_sha256` is 64 hexadecimal characters, without an algorithm prefix. No replacement response or alternate file is fetched on failure. The URL's single response is the input snapshot; callers needing identity with a prior artifact should provide its size and SHA-256.

Upload destinations: the API hosts are matched exactly. kDrive's numbered upload
nodes (`1-14-v3-12.upload.kdrive.infomaniak.com`, then `1-14-v3-13…` from
27 December 2026) are matched as one family directly under
`upload.kdrive.infomaniak.com`; see `isKDriveUploadHost`. The earlier exact match
on a single node made every binary upload fail when kDrive moved to the next.
Credentials still go nowhere else: no other label, deeper subdomain or suffix.

### Upload slot (hosts without native file objects)

`kdrive_upload_file_ref` depends on the host turning a file selection into a
`{file_id, download_url}` object. ChatGPT does; Claude does not, so there every
binary upload failed: the file-reference tool got a string, and the model's own
files are not on an approved download host. Found on 27 December 2026, when a
Claude chat could file text in kDrive but not two font files.

`kdrive_create_upload(path, size, sha256)` is the path for those hosts. It checks
the name, resolves the existing destination folder, and returns a single-use
`upload_url`. The model's shell then sends the raw bytes in one request:
`curl --fail-with-body -T FILE -H "Content-Type: application/octet-stream" UPLOAD_URL`.
`PUT /upload/:token` streams the request body into the same `conflict=error`
chunked session as every other binary upload, and answers with JSON: `201` and
the saved file's path, size, SHA-256 and Open in kDrive link, or an error with
`binary_error_code`, `stage` and `trace_id`.

The slot is a signed token of type `upload`. It binds the owner, drive,
destination folder ID, file name, exact byte length, SHA-256 and a ten-minute
expiry, and carries a nonce held in the owner-and-drive nonce store. So:

- It writes nothing by itself. The tool is not read-only, so the host asks the
  user to approve it like any write; the `PUT` happens outside MCP approval.
- Possessing the URL allows uploading only the exact file that was approved. A
  different length is refused before any provider request, and a different
  digest is refused before the file is finalized.
- It starts at most one upload. The nonce is consumed before the first provider
  request; a wrong method, Content-Length or missing body is refused without
  spending it. After a failed upload the slot is spent: check the destination,
  then reserve another.
- It never overwrites, never creates the folder, and returns no provider
  credentials or provider error text.

Limits are the binary limits: 100 MiB by default and the two-minute deadline.
The stdio server registers the tool and answers with an unsupported-endpoint
error, as it does for export.

## Export

Resolve the exact file ID and capture its current ETag/size, checking metadata again before accepting it. Version history is not a current-version locator: the reported PDF returned an empty history despite stable, readable current bytes. New exports therefore use the current ETag as `resolved_version`, not a guessed historical version ID. Both the initial hash read and later handoff check that ETag before and after streaming the current file by ID. The signed link binds the owner, drive, file ID, ETag, name, MIME, byte length, SHA-256 and five-minute expiry; it contains no provider access token. The handoff additionally verifies the signed digest and length, withholding the final chunk until validation completes. No path is re-resolved and no changed content is accepted as a complete download.

This is a fail-closed content reference, not retained storage: if the file changes or disappears before redemption, export again. It does not guarantee old bytes remain downloadable for the whole expiry window. Previously issued numeric historical-version links still use the version-specific endpoint and never fall back to current content. Missing ETags, metadata drift, length mismatch or digest mismatch fail closed.

On a cold export, bytes are read once for hashing and again for handoff; this trades bandwidth for a digest available before downstream download. Repeat exports can reuse the verified digest within the authenticated cache scope described below. `GET /binary/:token` streams raw bytes with attachment, MIME, length, digest ETag, no-store and no-referrer headers; `HEAD` returns signed metadata. Range requests are not implemented (a full 200 response is returned). Streaming digest/length errors terminate the response; consumers must reject incomplete downloads and should verify the supplied SHA-256. Already-delivered bytes cannot be recalled.

### Repeat-export optimization

The remote Worker uses a SQLite-backed Durable Object isolated by authenticated
owner and drive, so verified digests survive MCP session changes and object
eviction. The local stdio server retains a per-registration in-memory cache.
Both use 128 entries, a fixed ten-minute TTL, and least-recently-used eviction.
Keys include drive ID, file ID, exact version/ETag (including its type), and byte
length. Only verified SHA-256 and size are stored—not file bytes, paths,
credentials, file objects, or signed URLs. A storage alarm removes expired
remote entries. There is no cross-account sharing or public cache endpoint.

Deployment requires the `KDRIVE_BINARY_DIGESTS` binding and additive `v3`
`KDriveBinaryDigestStore` migration in `remote/wrangler.jsonc`. Auth and existing
MCP/nonce objects are unchanged. Cache read/write errors fall back to the normal
verified export and produce only a bounded diagnostic code. Cache reads and writes
each have a one-second wait limit, also interrupted by the overall export deadline.
A cache-read timeout falls back to hashing; a cache-write timeout does not prevent
returning verified bytes' reference. An expired overall deadline still fails the
export. Timing out the wait does not cancel remote RPC: late verified writes may
complete, and late failures remain handled without logging their contents.

Every export still resolves the requested path and checks fresh file metadata and
access before consulting the cache. A hit uses current name/MIME metadata and
issues a fresh short-lived reference. Failed or interrupted reads never populate
the cache. Changed version, size, or replacement file ID causes a miss. Cache hits
do not extend cache TTL or bypass limits. Concurrent cold exports may each perform
their own read; this patch does not share cancellable in-flight streams.

Every redemption still downloads bytes and verifies the pinned version, byte
length, and SHA-256; the cache is not used on that delivery path. Even a provider
returning different bytes for the same ETag fails the existing digest check.
First-time transfers are unchanged. An automated 25 MiB fixture proves two exports
plus one redemption use two full provider reads instead of three (25 MiB avoided);
this is a byte-count assertion, not a live latency benchmark.

Safe diagnostic events include `digestCacheHit` and `avoidedDownloadBytes`. Health
reports the cache scope and bounds under `connector.optimizations`. After deployment,
export the same unchanged large file twice across fresh authenticated sessions,
check hit/miss events, and redeem the second reference with full digest
verification. No uploads or mutations are needed for that smoke test.

The previous registration-local implementation produced two live cache misses
on the 27 MB fixture. A subsequent sanitized trace showed distinct MCP sessions;
that is consistent with per-registration cache loss, although those session
events were not individually correlated to export trace IDs. Worker tests now
cover shared digests across registrations and actual Durable Object eviction,
owner/drive isolation, absolute expiry, LRU bounds, and fresh authorization.
Live verification on 2026-10-05 passed after deploying commit `e0fe1f4` as Worker
`f8cd0637-8d56-427f-ae66-0ce9c55a762f` (capability revision `2026-10-05.3`):

- The 27,002,376-byte *Wisdom of Laotse* PDF exported at version `8cd4803d9ff8ef4d`.
- Cold trace `fd2045e8-073b-4f74-a616-72db7959a19b`: cache miss, server duration 6034 ms.
- Warm trace `ed4153a0-fe98-4a19-983a-2b68959dca95`: cache hit, server duration 2369 ms,
  `avoidedDownloadBytes: 27002376`. Sanitized session fingerprints differed between
  these correlated traces, confirming reuse across MCP sessions.
- Redeeming the second reference returned HTTP 200 and exactly 27,002,376 bytes.
  Independently streamed SHA-256 matched the reference:
  `a488df9b943079da2c4e4960430c163a4bc5f2d6c90d8157e919cb17a602bf1a`.
- Authenticated health reported the deployed build and `authenticated_owner_drive`
  scope. No reconnect, permission change, or kDrive mutation was performed.

These timings are one live sample, not a latency guarantee. Restart persistence
and timeout fallback remain automated-test coverage, not live fault-injection claims.
Signed download references and raw session IDs are intentionally not recorded.

The signed link is deliberately usable without the ChatGPT OAuth session by the intended consumer. Anyone possessing it can use it until expiration. Revoking the ChatGPT connection does not individually revoke outstanding five-minute capabilities; changing the signing secret or allowed owner invalidates them. Do not publish links, paste them into tickets, or log their full URLs. Cloudflare/request-log access must be treated as sensitive. Native MCP `resource_link` is returned alongside the URL, but an OpenAI-owned `file_id` cannot be fabricated; actual host materialization and cross-plugin ingestion require live verification.

## SSRF and limits

- HTTPS only, default port only, no URL userinfo or fragments. Reject all literal IP addresses, localhost/internal host forms, private/link-local/metadata destinations, and unapproved domains.
- `KDRIVE_BINARY_SOURCE_HOSTS` is a comma-separated **exact trusted-host allowlist**. The current defaults are recorded in [`DEFAULT_BINARY_SOURCE_HOSTS`](../src/binary-source-hosts.ts) and the [Worker configuration](../remote/wrangler.jsonc). A regression test requires both lists to match. Connection diagnostics expose the effective list (including configured overrides) in `binary_source_policy.trusted_hosts`, with a separate policy revision. The observed hosts were individually DNS/TLS checked; this is not proof that every ChatGPT upload uses them. Redirect targets must also be approved. Add only verified file-provider hostnames from actual host-issued references or explicitly reviewed public download sources. No `*.blob.core.windows.net`, `*.archive.org` or other wildcard. Other hosts fail closed; do not broaden automatically.
- Public A/AAAA checks run for every hop, in addition to the allowlist. DNS preflight is not address pinning: an administrator must never approve attacker-controlled/rebinding DNS or a host exposing an internal proxy. The portable Workers fetch API does not provide a pinned-address dialer. Arbitrary-public-URL support would require a hardened egress proxy; it is intentionally not claimed here.
- Single-stack hosts are supported: an absent family may report `ENODATA` in Node or `ENOTFOUND` in workerd. At least one address must still resolve, every returned address must be public, and all other DNS failures (including timeouts) fail closed. A credential-free workerd probe reproduced public A records plus `ENOTFOUND` for absent AAAA records on the kDrive download CDN.
- Workerd can also include CNAME alias strings in `resolve4`/`resolve6` results. Valid DNS names are excluded from IP classification; at least one terminal IP is still required and every actual IP must be public. Alias-only, malformed, mixed-private and private results are rejected.
- Three redirects maximum; no source Authorization/Cookie/Referer forwarding. Provider credentials are used only on fixed/validated Infomaniak API upload hosts, not source or CDN downloads.
- 100 MiB binary limit, separate from the existing inline limits. Worker setting: `KDRIVE_MAX_BINARY_BYTES`. Source response must identify its size or caller supplies `expected_size`. Streaming byte counts enforce the limit even if the source lies.
- Two-minute binary transfer deadline, bounded chunk buffers and sequential upload backpressure. Tool/host/platform limits may end a transfer sooner. This is not a promise of unlimited transfers.

Remote exports require the HTTPS Worker endpoint. Stdio exposes the export tool with an actionable unsupported-endpoint error; native/URL uploads work with its trusted-host configuration and 100 MiB limit.

## Automated verification versus live acceptance

For observed live outcomes, use the [dated acceptance record](binary-interop-acceptance.md): Codex → Acrobat and a generated PNG → kDrive → independent export/hash round trip passed through the host adapter. Direct ChatGPT → Acrobat remains blocked; the earlier EPUB failure has not been separately retested. The checklist below describes required coverage, not completed results.

`npm test` runs without credentials. Contract tests cover the requested PDF path against mock provider responses, raw HTTP handoff, a locally generated ~500 KB EPUB ZIP round trip, 99 MiB lazy-stream upload with measured bounded read-ahead, digest/size mismatches, failed chunks, version drift, signed-link scoping/expiry/tampering, redirects, size caps, and forbidden URLs. The EPUB contains an uncompressed mimetype entry, container, package, navigation and XHTML chapter; this tests transport, not a third-party EPUB conformance validator or ChatGPT generation. A PDF-shaped fixture tests raw delivery, **not live Acrobat extraction**. Worker tests exercise streaming/hash code in workerd. Local CLI tests additionally cover a 269 MB synthetic stream, private snapshots/downloads, independent readback, cancellation cleanup, and committed-but-unverified receipts.

Live acceptance remains a release gate; do not mark it passed from unit tests:

1. Deploy the reviewed implementation and rescan ChatGPT metadata. Confirm all three new tools and the native file-input schema are present. No reauthorization should be needed merely for new descriptions/tools; observe actual host behavior.
2. Export `/Private/05 Reference/Reading/Philosophy & Spirituality/Zen Mind, Beginner's Mind.pdf`. Send the raw ref/URL directly to Acrobat `pdf_to_markdown` through its supported ingestion interface. Confirm readable extracted text without user re-upload. If Acrobat cannot ingest HTTPS/MCP resource links, record its required asset contract rather than claiming success.
3. Generate a valid EPUB of roughly 500 KB in ChatGPT. Record original size and SHA-256 using a file tool, not model-encoded bytes. Upload its native host ref to a newly agreed, non-existing QA path. Export it back; compare byte length and SHA-256 with the original. Never overwrite the user's named reading file for QA.
4. Repeat with a 25–50 MiB lazy-generated binary and an agreed new destination. Record timing, memory/chunk behavior, and byte-for-byte identity. Confirm no base64 content appears in tool arguments/results.
5. Attempt forbidden source URLs and mismatched digests. Verify no successful finalization and no completed destination file. Confirm an existing destination cannot be overwritten. Test expiry and deletion of the pinned version (only with an explicitly disposable fixture).
6. Preserve evidence without signed URLs or credentials. Cleanup of QA files requires explicit scope; do not delete real user files.

No live uploads, private PDF disclosures to downstream tools, deployment, or plugin refresh are performed by the automated suite.

## File-parameter investigation (2026-10-01)

### Follow-up: generated-file source regions (2026-10-09)

A local generated SVG passed through Codex's native file adapter reached the
connector as an HTTPS file object, then failed with `SOURCE_HOST_DENIED`, trace
`532038f4-bd94-4dac-b41b-7654c109f243`. The adapter supplied the previously
unlisted exact host `sdmntprbrazilsouth.oaiusercontent.com`. The user-provided
MXPF shared conversation's manifest download also served valid JSON from
`sdmntprsouthcentralus.oaiusercontent.com`. Defaults and Worker configuration
now include these observed exact hosts, plus `sdmntprwestus.oaiusercontent.com`
observed on the subsequent native SVG retry (trace
`2ef9cc27-dd8a-4192-a1a7-e224ad2f1911`) and `sdmntprnortheu.oaiusercontent.com`
(trace `603cc0d8-71c5-4266-a3b5-6eaf5d1efced`). The host can choose a different
region for each native upload, including retries of the same file. Future unobserved hosts still
fail closed; this is not a claim that every ChatGPT storage region is supported.

[OpenAI's file-input contract](https://developers.openai.com/plugins/reference#file-apis)
requires an object with required `download_url`/`file_id` and optional declared
`mime_type`/`file_name`, plus `openai/fileParams`. The server already implements
that contract; the model-facing string is the host adapter's selection input.
Passing the wrong representation at either layer is a separate failure. Native
Library selection requires host-granted access: the connector cannot enumerate
or resolve Library folder names, private local paths, or bare file IDs. Library
files must be selected/attached using the host's supported mechanism. No API key,
public intermediary storage, or new OAuth permission is required for an already
authorized native file object from an approved host.

Binary errors now include matching structured/text diagnostic codes, including
`binary_error_code`: the live host normalized `error_code` to `INVALID_ARGUMENT`
even when the server supplied the specific code. Known
SAS `se` expiry is reported as `SOURCE_URL_EXPIRED` before fetching; it is not
used to authorize anything. HTTP 401/403 are source authentication/access errors,
not proof of expiry. HTTP 404/410 are unavailable source references. Size limits,
missing length, integrity mismatch, and pre-finalization HTTP 409 conflicts have
distinct codes. Uncertain finalization still takes precedence: inspect the
destination before retrying. Signed URLs and source response bodies are never
included in these errors. Source credential headers are not forwarded; redirects
remain manual, limited to three, with host/DNS validation on every hop. Hash and
length are checked before finalization; `conflict: error` prevents replacement or
automatic duplicate renaming. Verify destination bytes separately before claiming
archive completion.

The raw MCP declaration already uses an object with `download_url`, `file_id`, optional `mime_type`/`file_name`, and `_meta["openai/fileParams"]: ["file_ref"]`, matching OpenAI's linked file-input contract. Node and Worker discovery regression tests now verify the **serialized `tools/list` response**, not just registration-time Zod objects. Direct MCP string arguments fail schema validation before any provider request.

The host-facing string parameter and the raw MCP object are different layers: Codex explicitly describes its string as a local file path which the host uploads/resolves. ChatGPT may expose a different selection mechanism. A model-facing string by itself is not proof that the MCP declaration lacks the adapter. Do not manually pass an object to a host surface that requires a selection string, and do not invent a file ID or download URL. The remote connector cannot resolve `/mnt/data` itself.

The reported source-policy error is emitted after MCP argument validation, while validating a download URL. It is not the raw-MCP error for passing a string instead of an object. The previous error conflated unapproved hosts, unresolved URIs, and unsafe URLs. New diagnostics distinguish unresolved local/sandbox/file references and an HTTPS host outside the allowlist, without echoing paths, queries, credentials, or arbitrary hostnames. A rejected OpenAI file hostname is classified separately; this classification does not grant it trust.

The exact regional host observed in an earlier successful host transfer has been added to defaults and Worker configuration and deployed on 2026-10-01 as Worker version `e6c95ce0-e65d-490d-9ee4-2a5d0f79ee63`. The Keepinghaus PNG's actual resolved host has not been captured, so this is a concrete compatibility correction, not a verified fix for that specific invocation. The existing Inspector grant returned 401 during a read-only production schema check; no token refresh or authentication change was performed. The browser blocked the attempted settings-page access, so supported client metadata refresh remains unverified. A ChatGPT-native PNG acceptance test was requested in the existing test conversation; its result must be recorded separately from deployment success.

Acceptance: in the source ChatGPT conversation, select the generated PNG through the host file parameter. Use a new agreed QA destination, never overwrite the Keepinghaus image. Record original size/digest outside model context; upload with expected size/digest; verify returned path/name/MIME/length/version; export and independently hash returned bytes. Stop on a host-policy error and inspect only the privately verified source hostname before considering another exact allowlist entry. No wildcard trust, base64 fallback, manual bearer URL, or intermediary storage.

### Post-deployment PNG check (2026-10-01)

The existing ChatGPT test conversation handed execution to Work mode (task `Run kDrive PNG upload acceptance`); this is not a direct ChatGPT-runtime acceptance pass. That task generated an RGB PNG (1254×1254, 881,567 bytes), independently hashed it as `b5f80d3e4e10129e25db57ef2449502258ef3ee2d3a82dd33c870a0c1dedcb00`, verified `/Private/00 Inbox/connector-qa-20261001-fileparam-e6c95ce0.png` was absent, and invoked `kdrive_upload_file_ref` through the host-managed adapter with expected size and digest.

The deployed diagnostic returned: `Binary OpenAI file host is not on the exact trusted-host allowlist. The host adapter supplied an HTTPS URL, but kDrive source policy rejected its hostname.` The task checked the destination again and reported it remained absent. No export/roundtrip was attempted. This isolated a remaining source-host policy mismatch after host resolution. No existing kDrive file was modified.

Follow-up: a bounded hostname-only diagnostic (regional `sdmnt…oaiusercontent.com` names only, never URL paths/queries) identified `sdmntprnorthcentralus.oaiusercontent.com` on a retry of that same generated PNG through the native adapter. Public A/AAAA validation passed and a credential-free HTTPS HEAD verified TLS (the bare root returned HTTP 400). This exact observed hostname was added to defaults and Worker configuration; nested subdomains, suffix lookalikes and other unapproved hosts remain rejected. No wildcard trust or source credentials were added. This is evidence for the Work/Codex native adapter; direct ChatGPT-runtime acceptance still requires its own test.

Further live isolation found a second bug: this workerd version rejects `redirect: "error"` at request construction. Binary provider requests now use `manual` and reject non-2xx statuses without forwarding credentials. Session creation then returned the exact hostname `1-14-v3-12.upload.kdrive.infomaniak.com`; public DNS and TLS checks passed, and this provider-issued hostname was added to the chunk-destination allowlist. Other provider hosts still fail closed.

Intermediate deployment: `cce53d61-ba32-4f8f-8003-38483ebaba88` passed source policy and session creation but failed chunk upload with HTTP 302. No redirect was followed and finalization was not started. This historical failure is superseded by the successful round trip below.

Earlier deployment `2c686fea-e68f-4feb-88ec-e7d314539e64` fixed POSTing chunks to the upload origin's `/` and unsupported `etag,version` finish expansions. The current source-policy/DNS fix deployed as `5d498ddf-b5ed-4ea1-a838-928d1870c612`: one exact ChatGPT Azure hostname was added and workerd CNAME answers are no longer misclassified as private IPs. The ChatGPT QA PNG now exists and its exported bytes independently match the original digest. See the [acceptance record](binary-interop-acceptance.md). No redirect-following permission or wildcard trust was added; unknown hosts still fail closed.

## Large-file host materialization

`kdrive_export_file` is the primary read-only download action; it is not constrained by the inline 2 MiB read limit. Keep its existing name for compatibility. The raw reference carries name, MIME, size, resolved version, hash and expiry; it is not a native ChatGPT `file_id`.

`materializeBinaryReference` in `src/binary-materialize.ts` is an optional **local Node host bridge**, not Worker filesystem access. It streams a reference into an exclusively created private temporary directory, checks size/SHA-256, and returns a local path only after verification. Interrupted, expired, oversized, truncated or corrupt transfers remove their own partial directory. It accepts only the configured connector origin, does not follow redirects, and never returns/logs the signed URL. Files use mode 0600 on Unix and inherit a current-user-only ACL on Windows. See [local file permissions](local-transfer.md). Successful files remain for the host/task to reuse and later clean up.

After `npm run build`, feed raw reference JSON to `node dist/download-cli.js` through stdin, not a command-line argument. Set `KDRIVE_CONNECTOR_BASE_URL` only for a different trusted connector deployment. The output is bounded metadata and `local_path`; give that path to tools whose native host adapter explicitly accepts local files. A ChatGPT runtime with no supported import bridge remains a separate integration limitation.

The endpoint returns HTTP 410 for invalid/expired/unavailable references. Refresh with `kdrive_export_file` and compare `resolved_version` before resuming a task. It currently advertises `Accept-Ranges: none`; range/chunk retrieval and server-side OCR are intentionally deferred, not silently approximated. Full-stream integrity checks remain in place. OCR/extraction belongs to a downstream PDF tool in this patch.

Transport integration tests exercise lazy 25 MiB PDF-shaped data, image/EPUB/Office/archive payloads, Unicode/space-containing names, expiry/refresh, corruption, truncation and cancellation. These are byte-transport fixtures, not document-format validation. Live evidence uses the actual 27002376-byte *Wisdom of Laotse* PDF, which downloads with the correct digest and opens/renders in Poppler. Acrobat's generic processing error remains unresolved.

## Local direct-transfer implementation

`src/local-transfer.ts` provides upload, download, and verification operations;
`src/transfer-cli.ts` is the local command entrypoint. It does not use the Worker
export endpoint or digest cache. Uploads snapshot a nonempty regular local file,
validate any supplied size/hash, and use the shared conflict-safe upload session.
After finalization, verification resolves the destination, requires the committed
file ID, and hashes a fresh direct-provider stream against the snapshot.

Downloads require a stable current ETag and size before and after streaming.
They return a private local file only after those checks and any supplied
checksum comparison pass. The local `version_id` is the checked current ETag,
not a promise of retained historical bytes. A computed checksum without an
expected digest is not independent proof of source identity.

The CLI emits sanitized metadata or an error code. Private upload receipts
persist source checksums before mutation and record commit/verification states.
Batch execution preflights an explicit manifest and stops after the first failure.
Safe local reads retry transient failures at most twice; upload requests never
automatically retry. See the local guide for retry and authentication deadlines.
 `UPLOADED_NOT_VERIFIED`
includes a receipt for a committed file; `UPLOAD_COMMIT_UNKNOWN` requires
destination inspection. Neither outcome should trigger an automatic re-upload.
See [local transfer setup and recovery](local-transfer.md) for commands,
credential boundaries, cleanup behavior, and the live verification record.

## Reliability diagnostics

`kdrive_connection_status` includes an additive `connector` object: package version,
running Worker deployment ID (`build_id`), capability revision, supported transports,
and effective byte/time limits. Stdio reports `unknown-local-build` and no remote
export capability. A deployment ID does not prove that ChatGPT has refreshed its
cached tool catalog; compare actual tool availability separately. The package
version remains 0.3.1; this patch is not a release/version bump.

Binary tool results include `trace_id`. Safe operational events record the operation,
stage, elapsed milliseconds, bytes, and stable error code—not filenames, paths,
file contents, source URLs, signed references, or credentials. New signed exports
carry the export trace ID so the download's `parentTraceId` can correlate the two;
older references without that field remain supported. Download responses include
`X-KDrive-Trace-Id`. Once streaming has started, failures terminate the stream and
are recorded in logs; HTTP status cannot be changed after headers have been sent.

Pre-stream failures distinguish invalid/expired references (410), changed pinned
versions (409), upstream failure (502), and timeout (504), with
`X-KDrive-Error-Code`. Upstream rate limiting uses 429. Authentication and access
failures retain 502 with distinct `UPSTREAM_AUTHENTICATION_FAILED` and
`UPSTREAM_ACCESS_DENIED` codes (not a client OAuth challenge). A missing pinned
file during either metadata check is treated as a version-unavailable failure.
Unknown upstream errors are never echoed. An unconfirmed
upload finalization reports `UPLOAD_COMMIT_UNKNOWN`: inspect the destination before
retrying. A confirmed upload with failed optional Open-in-kDrive link generation
still returns `status: uploaded` and `warning_code: OPEN_URL_UNAVAILABLE`.

Source fetches and upload-session/chunk requests preserve the same authentication,
access, rate-limit, and timeout categories. Once upload finalization has started,
`UPLOAD_COMMIT_UNKNOWN` takes precedence: do not automatically retry a write.

Operational logs use stderr, leaving stdout reserved for the stdio MCP protocol.
The local download bridge and CLI preserve allowlisted error codes and UUID trace
IDs, including traces on interrupted downloads, but never echo upstream bodies,
arbitrary headers, or signed URLs. Failed downloads still remove their private
partial files before returning an error.

CI runs both Node and Worker suites. These local checks do not establish live
ChatGPT file-adapter or downstream Adobe compatibility. After deployment, verify
the health build ID, a read-only export/download trace, and the refreshed tool
catalog. Do not perform live mutation QA without explicit approval.

## Compact result presentation — 2026-10-12

The result resource is `ui://kdrive/results-v4.html`; v2 and v3 remain aliases for
cached clients. Lists show five compact rows initially, with a shared parent
folder once. Native details controls expose full paths and previews on demand.
Show more reveals up to 20 additional already-returned rows at a time in a bounded
scroll area. A pagination note distinguishes unseen provider pages from collapsed
rows. Full results, cursors, and links remain in `structuredContent`; temporary
looking filenames are not suppressed. Button labels identify the file for screen
readers, and only HTTPS links are actionable.

These source changes require a later, separately authorized Worker deployment
and client tool/resource refresh to affect the remote ChatGPT panel. Local widget
checks do not establish that a deployed host has refreshed its cached resource.
