# Binary media transcription verification

Verified November 18, 2026 on MITRA. Production Worker version
`bdb49fa0-e7c1-4db9-b200-2d944d8301ca` was deployed using `npm run deploy`
from `remote`, after the relevant checks below passed.

## Results

HTTP range delivery works in production. Direct Descript URL ingestion still
fails during metadata discovery. Automated streaming into Descript's existing
upload API completed, and transcript export returned 6,110 words.

The integration source was `/Private/00 Inbox/College Admissions Symposium/Session 1 Behind the Scenes.m4a`.
It contains 32,043,162 bytes of AAC audio in an MP4/3GP container, with a duration
of 1,964.0653 seconds. Its signed SHA-256 remained
`b238653184ea5636012a5f0fb0ee41cba3b1cceebab9dd8c31c13a816bb45bc0`.
The original recordings were read only. Private bearer URLs are omitted.

## Confirmed cause and change

The previous binary route advertised `Accept-Ranges: none`, ignored incoming
Range headers, and returned 200 with the complete file for a one-KiB request.
Descript's connected transcription tool reproduced the reported range rejection.

The route now supports one inclusive byte range, including suffix and open-ended
forms, with exact 206 headers. Invalid, unsatisfiable, or multipart ranges receive
416 with the total size. HEAD ignores Range and returns full representation
headers with no body. If-Range accepts the signed strong ETag, otherwise GET
returns the complete file. Error responses to HEAD also have no body.

Ranges pass through the existing authenticated Infomaniak download and approved
CDN redirect path. API credentials stay off CDN requests. HTTPS, DNS/redirect
controls, the signed owner/drive/version capability, five-minute expiry, size
ceiling, transfer deadline, and full-download SHA-256 gate remain enforced.
The final selected chunk waits for upstream EOF and validation.

Native partial responses validate the exact Content-Range, body length and
before/after provider ETag/size. A partial body cannot independently be compared
with a whole-file SHA-256. Full-file reads still compare that digest. In the
tested recording, first/middle/tail byte-range hashes matched the corresponding
bytes from an independently hashed complete download.

Filtered production traces confirmed successful 1,024-byte upstream reads for
1,024-byte requests. Infomaniak supports native ranges on this tested download
path. If another origin returns 200, the fallback hashes its full stream while
selecting only the requested bytes. That fallback uses bounded chunk memory but
reads the entire origin file and can encounter existing Worker CPU/deadline
limits. No new storage, public sharing, bindings, or proxy service was introduced.

## Actual checks

Changed components are `src/byte-range.ts` (single-range parsing),
`src/binary-export.ts` (HTTP responses and streaming validation),
`src/kdrive-client.ts` (pinned upstream reads), and `src/binary-transport.ts`
(range forwarding through approved redirects). Regression coverage lives in
`test/binary-range.test.ts` and `remote/test-http/binary-http.test.mjs`.
The final Worker deployment is `bdb49fa0-e7c1-4db9-b200-2d944d8301ca`.
Source changes are local in `C:\Users\max\Code\kdrive-connector` and have not
been committed or pushed.

| Check | Result |
| --- | --- |
| Root and Worker TypeScript checks, root build, diff whitespace check | Passed |
| New range regression tests | 8 passed |
| Focused binary transport/range suite | 33 passed |
| Complete root suite on Windows | 216 passed, 13 failed |
| Unchanged baseline on Windows | 208 passed, same 13 failures |
| Worker suite | 35 passed |
| Full real-workerd HTTP suite | 5 passed |
| Final real-workerd binary HTTP rerun | Passed |
| Production HEAD | 200, size 32,043,162, no body |
| Production first, middle and suffix range | 206, exactly 1,024 bytes each |
| Production unsatisfiable range | 416, `bytes */32043162`, empty body |
| Production complete GET | 200, exact length and expected SHA-256 |
| Invalid binary capability | 410 |
| MCP without OAuth | 401 |
| Independent ffprobe against HTTPS export | Exit 0, AAC, duration 1,964.0653 s |

The root failures are existing POSIX private-file/directory permission checks in
local materialization, transfer, and receipt tests on Windows. They reproduce
on the unchanged base revision `6353fa0`. No permissions checks were removed.
Regression coverage includes corrupt and truncated bodies, wrong range metadata,
version drift, expired/invalid capabilities, redirects, If-Range, native and
fallback streaming, and bounded read-ahead/cancellation.

## Descript interoperability

After deployment, both `transcribe_audio_video(url=...)` and URL-based
`import_media` passed the earlier range gate but returned a metadata-discovery
error. Fresh references reproduced the failure. The precise service-side reason
is unknown. Independent ffprobe could parse the same HTTPS export. A temporary
Content-Disposition filename experiment did not resolve the error and was
removed from the final deployment.

To complete an end-to-end transcription test without manual file handling,
`import_media` created one private test project using the existing direct-upload
contract with the recording's MIME and size. A bounded stream transferred the
export directly into the returned upload URL and checked length and SHA-256.
The upload returned 200, the Descript job stopped with `result.status=success`,
and `export_transcript` returned 35,067 characters / 6,110 words. This consumed
1,964 seconds of Descript transcription allowance. Transcript accuracy was not
checked against every spoken word.

[Descript integration project](https://web.descript.com/47a5bacc-8218-43fd-bf3b-eb58b4c0c2aa/c1aab)

This verifies kDrive-to-Descript transcription through an automated stream upload.
It does not establish successful direct URL transcription. Hosts need a network
streaming runtime for this upload fallback. Signed URLs must stay out of logs,
saved manifests, and final answers.

## Adobe and follow-up

Adobe was not retested with the bearer URL. Its connected media input requires
an Adobe asset or a URL from an approved storage host. The earlier unsupported
asset-input error is separate from byte-range handling. A supported Adobe import
adapter would be needed for that workflow.

The remaining direct-URL follow-up is to investigate Descript's metadata fetch
service using a fresh private reference, the observed request traces, and the
independent parser result. Do not assume the source is corrupt or loosen the
connector's authorization/expiry rules. Obtain user authorization before sending
recordings or diagnostic material to support.
