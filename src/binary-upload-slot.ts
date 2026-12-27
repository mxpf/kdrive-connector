import { BINARY_MAX_BYTES, BINARY_TIMEOUT_MS, BinaryTransferError } from "./binary-transport.js";
import { binaryErrorCode, binaryTrace } from "./binary-diagnostics.js";
import type { KDriveClient, KDriveFile } from "./kdrive-client.js";
import { UPLOAD_SLOT_TTL_MS, assertUploadPayload, signKDrivePayload, verifyKDrivePayload, type OperationNonceStore } from "./operation-token.js";

// For hosts that cannot hand the connector a native file object (Claude, for
// one): the model reserves a slot for one exact file, then its own shell sends
// the raw bytes in a single HTTP PUT. The slot is single-use, short-lived, and
// pinned to the destination, byte length and SHA-256, so possessing the URL
// lets someone upload only the very file the user approved.

export interface BinaryUploadSlot {
  upload_url: string; method: "PUT"; headers: Record<string, string>;
  path: string; file_name: string; size_bytes: number; sha256: string;
  expires_at: string; single_use: true; next_step: string;
}

export async function createBinaryUploadSlot(secret: string, origin: string, subject: string, driveId: number,
  target: { directoryId: number; path: string; fileName: string }, expected: { size_bytes: number; sha256: string; trace_id?: string },
  nonceStore: Pick<OperationNonceStore, "issue">, now = Date.now()): Promise<BinaryUploadSlot> {
  const base = new URL(origin);
  if (base.protocol !== "https:") throw new Error("Binary upload slots require HTTPS.");
  const expiresAt = now + UPLOAD_SLOT_TTL_MS;
  const sha256 = expected.sha256.toLowerCase();
  const jti = crypto.randomUUID();
  const token = await signKDrivePayload(secret, {
    v: 1, type: "upload", jti, driveId, directoryId: target.directoryId, path: target.path, subject: subject.toLowerCase(),
    fileName: target.fileName, size: expected.size_bytes, sha256, issuedAt: now, expiresAt,
    ...(expected.trace_id ? { traceId: expected.trace_id } : {}),
  });
  await nonceStore.issue(jti, expiresAt);
  return {
    upload_url: `${base.origin}/upload/${token}`, method: "PUT", headers: { "Content-Type": "application/octet-stream" },
    path: target.path, file_name: target.fileName, size_bytes: expected.size_bytes, sha256,
    expires_at: new Date(expiresAt).toISOString(), single_use: true,
    next_step: "Send the file's raw bytes in one HTTP PUT to upload_url, for example: curl --fail-with-body -T FILE -H \"Content-Type: application/octet-stream\" UPLOAD_URL. The JSON response reports the saved file. Never paste bytes or base64 into a tool call, and never show upload_url to the user.",
  };
}

export async function serveBinaryUploadSlot(request: Request, token: string, config: {
  secret: string; subject: string; driveId: number; client: Pick<KDriveClient, "uploadBinary">; maxBytes?: number;
  nonceStore: Pick<OperationNonceStore, "consume">; buildOpenUrl?: (file: KDriveFile) => Promise<string> | string;
}): Promise<Response> {
  const headers = new Headers({ "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-type": "application/json; charset=utf-8" });
  let trace = binaryTrace("binary_upload_slot");
  const reply = (status: number, body: Record<string, unknown>) => {
    headers.set("x-kdrive-trace-id", trace.traceId);
    return new Response(JSON.stringify({ ...body, trace_id: trace.traceId }), { status, headers });
  };
  const fail = (status: number, code: string, message: string) => {
    trace.complete(false, code);
    headers.set("x-kdrive-error-code", code);
    return reply(status, { error_code: code, binary_error_code: code, stage: trace.stage, message });
  };
  let payload;
  try {
    const verified = await verifyKDrivePayload(config.secret, token);
    assertUploadPayload(verified);
    if (verified.expiresAt <= Date.now() || verified.driveId !== config.driveId || verified.subject !== config.subject.toLowerCase()
      || verified.size > (config.maxBytes ?? BINARY_MAX_BYTES)) throw new Error("Invalid upload slot");
    payload = verified;
  } catch {
    return fail(410, "REFERENCE_INVALID_OR_EXPIRED", "This upload slot is invalid or expired. Nothing was uploaded. Call kdrive_create_upload for a fresh slot.");
  }
  trace = binaryTrace("binary_upload_slot", payload.traceId);
  trace.progress("validate_reference");
  if (request.method !== "PUT") { headers.set("allow", "PUT"); return fail(405, "METHOD_NOT_ALLOWED", "Send the file bytes with HTTP PUT. The slot is still unused."); }
  const declared = request.headers.get("content-length");
  if (declared !== null && declared !== String(payload.size)) {
    return fail(400, "INTEGRITY_MISMATCH", "The request's Content-Length differs from the size this slot was reserved for. Nothing was uploaded and the slot is still unused.");
  }
  if (request.headers.has("content-encoding")) return fail(400, "INTEGRITY_MISMATCH", "Send the raw bytes without a Content-Encoding. Nothing was uploaded and the slot is still unused.");
  if (!request.body) return fail(400, "INTEGRITY_MISMATCH", "The request has no body. Nothing was uploaded and the slot is still unused.");
  // Consumed before any provider request: one slot can start at most one upload.
  if (!await config.nonceStore.consume(payload.jti, Date.now())) {
    return fail(409, "REFERENCE_INVALID_OR_EXPIRED", "This upload slot was already used. Check the destination before asking for another slot.");
  }
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new DOMException("Binary transfer timed out.", "TimeoutError")), BINARY_TIMEOUT_MS);
  const abort = () => controller.abort();
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) controller.abort();
  try {
    const result = await config.client.uploadBinary(payload.driveId, {
      body: request.body, size: payload.size, fileName: payload.fileName, directoryId: payload.directoryId,
      expectedSha256: payload.sha256, signal: controller.signal, onProgress: trace.progress,
    });
    trace.progress("presentation", result.size_bytes);
    let openUrl: string | undefined;
    try { openUrl = await config.buildOpenUrl?.(result.file); } catch { /* The upload is already committed. */ }
    trace.complete(true);
    return reply(201, {
      status: "uploaded", path: result.file.path ?? payload.path, file_name: result.file.name,
      mime_type: result.file.mime_type ?? "application/octet-stream",
      size_bytes: result.size_bytes, sha256: result.sha256, resolved_version: result.file.etag ?? null,
      ...(openUrl ? { openUrl } : {}),
    });
  } catch (error) {
    const code = binaryErrorCode(error);
    const status = code === "DESTINATION_CONFLICT" ? 409 : code === "INTEGRITY_MISMATCH" ? 422 : code === "TRANSFER_TIMEOUT" ? 504 : code === "UPSTREAM_RATE_LIMITED" ? 429 : 502;
    // Provider errors may echo credentials; only the connector's own messages are returned.
    return fail(status, code, error instanceof BinaryTransferError ? error.message
      : "The upload failed. No credentials are included in this error. This slot is spent: check the destination before asking for another.");
  } finally {
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", abort);
  }
}
