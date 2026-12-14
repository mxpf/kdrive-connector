import { createHash } from "node:crypto";
import { BINARY_MAX_BYTES, BINARY_TIMEOUT_MS, EXPORT_TTL_MS, BinaryTransferError, type BinaryExportReference } from "./binary-transport.js";
import { binaryErrorCode, binaryTrace } from "./binary-diagnostics.js";
import type { KDriveClient, KDriveFile } from "./kdrive-client.js";
import { assertExportPayload, signKDrivePayload, verifyKDrivePayload } from "./operation-token.js";
import { parseByteRange } from "./byte-range.js";

export async function createBinaryExport(secret: string, origin: string, subject: string, driveId: number,
  file: KDriveFile, versionId: number | string, digest: { size_bytes: number; sha256: string; trace_id?: string }, now = Date.now()): Promise<BinaryExportReference> {
  const base = new URL(origin);
  if (base.protocol !== "https:") throw new Error("Binary exports require HTTPS.");
  const expiresAt = now + EXPORT_TTL_MS;
  const mime = file.mime_type && /^[\w.+-]+\/[\w.+-]+$/.test(file.mime_type) ? file.mime_type : "application/octet-stream";
  const token = await signKDrivePayload(secret, {
    v: 1, type: "export", driveId, fileId: file.id, versionId, subject: subject.toLowerCase(),
    fileName: file.name, mimeType: mime, size: digest.size_bytes, sha256: digest.sha256,
    issuedAt: now, expiresAt,
    ...(digest.trace_id ? { traceId: digest.trace_id } : {}),
  });
  return { file_name: file.name, mime_type: mime, ...digest,
    download_url: `${base.origin}/binary/${token}`, expires_at: new Date(expiresAt).toISOString(),
    resolved_version: String(versionId),
  };
}

export async function serveBinaryExport(request: Request, token: string, config: {
  secret: string; subject: string; driveId: number; client: Pick<KDriveClient, "downloadVersionStream">; maxBytes?: number;
}): Promise<Response> {
  const headers = new Headers({ "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" });
  let trace = binaryTrace("binary_download");
  let validReference = false;
  try {
    const payload = await verifyKDrivePayload(config.secret, token);
    assertExportPayload(payload);
    if (payload.expiresAt <= Date.now() || payload.driveId !== config.driveId || payload.subject !== config.subject.toLowerCase()
      || payload.size > (config.maxBytes ?? BINARY_MAX_BYTES)) throw new Error("Invalid export");
    validReference = true;
    trace = binaryTrace("binary_download", payload.traceId);
    headers.set("x-kdrive-trace-id", trace.traceId);
    if (!["GET", "HEAD"].includes(request.method)) { headers.set("allow", "GET, HEAD"); trace.complete(false, "METHOD_NOT_ALLOWED"); return new Response(null, { status: 405, headers }); }
    headers.set("content-type", payload.mimeType);
    headers.set("content-disposition", `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(payload.fileName).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}`);
    headers.set("content-length", String(payload.size));
    headers.set("etag", `"sha256-${payload.sha256}"`);
    headers.set("accept-ranges", "bytes");
    // Range applies to GET only. A stale If-Range validator requests the full file.
    const rangeHeader = request.headers.get("range");
    const ifRange = request.headers.get("if-range");
    const range = request.method === "GET" && rangeHeader && (!ifRange || ifRange === headers.get("etag"))
      ? parseByteRange(rangeHeader, payload.size) : undefined;
    if (range === null) {
      headers.set("content-range", `bytes */${payload.size}`);
      headers.set("content-length", "0");
      trace.complete(false, "RANGE_NOT_SATISFIABLE");
      return new Response(null, { status: 416, headers });
    }
    const responseSize = range ? range.end - range.start + 1 : payload.size;
    const status = range ? 206 : 200;
    if (range) {
      headers.set("content-range", `bytes ${range.start}-${range.end}/${payload.size}`);
      headers.set("content-length", String(responseSize));
    }
    if (request.method === "HEAD") { trace.complete(true); return new Response(null, { headers }); }
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), BINARY_TIMEOUT_MS);
    const abort = () => controller.abort();
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) controller.abort();
    const cleanup = () => { clearTimeout(deadline); request.signal.removeEventListener("abort", abort); };
    let upstream: Response;
    trace.progress("download");
    try { upstream = await config.client.downloadVersionStream(payload.driveId, payload.fileId, payload.versionId, controller.signal, range); }
    catch (error) { cleanup(); throw error; }
    const partial = upstream.status === 206;
    const expectedRange = range ? `bytes ${range.start}-${range.end}/${payload.size}` : null;
    const upstreamSize = partial ? responseSize : payload.size;
    const upstreamLength = upstream.headers.get("content-length");
    if (!upstream.body || (upstream.status !== 200 && !partial)
      || (upstream.headers.get("content-encoding") ?? "identity") !== "identity"
      || (partial && (!range || upstream.headers.get("content-range") !== expectedRange))
      || (upstreamLength !== null && upstreamLength !== String(upstreamSize))) {
      cleanup(); controller.abort(); await upstream.body?.cancel();
      throw new BinaryTransferError("Invalid pinned binary response metadata", "INTEGRITY_MISMATCH");
    }
    const reader = upstream.body.getReader();
    let size = 0;
    let pending: Uint8Array | undefined;
    // Partial bytes cannot be compared to a whole-file digest. Native ranges
    // retain provider version checks and exact range/length validation. Complete
    // upstream reads still verify the signed SHA-256, including Range fallbacks.
    const hash = !partial || responseSize === payload.size ? createHash("sha256") : undefined;
    const body = new ReadableStream<Uint8Array>({
      async pull(output) {
        try {
          while (true) {
          controller.signal.throwIfAborted();
          const { done, value } = await reader.read();
          controller.signal.throwIfAborted();
          if (done) {
            if (size !== upstreamSize || (hash && hash.digest("hex") !== payload.sha256)) throw new BinaryTransferError("Binary integrity failure", "INTEGRITY_MISMATCH");
            if (pending) output.enqueue(pending);
            trace.progress("download", size); trace.complete(true);
            cleanup(); reader.releaseLock(); output.close(); return;
          }
          const offset = size;
          size += value.byteLength;
          if (size > upstreamSize) throw new BinaryTransferError("Binary size exceeded", "INTEGRITY_MISMATCH");
          hash?.update(value);
          // When the origin ignores Range, hash the full pinned stream and
          // select the requested bytes without storing the complete file.
          const selected = range && !partial
            ? value.subarray(Math.max(0, range.start - offset), Math.max(0, Math.min(value.length, range.end - offset + 1)))
            : value;
          if (!selected.length) continue;
          // Withhold the final selected chunk until EOF validates version and
          // length, plus SHA-256 when reading the complete upstream file.
          const previous = pending;
          pending = selected;
          if (previous) { output.enqueue(previous); return; }
          }
        } catch (error) {
          trace.progress("download", size);
          trace.complete(false, binaryErrorCode(error));
          cleanup(); controller.abort(); await reader.cancel().catch(() => undefined);
          output.error(new Error("Pinned binary download failed integrity or deadline validation."));
        }
      },
      async cancel() { trace.progress("download", size); trace.complete(false, "DOWNLOAD_CANCELLED"); cleanup(); controller.abort(); await reader.cancel().catch(() => undefined); },
    });
    // workerd ignores a manually supplied Content-Length on an ordinary stream.
    // Keep the integrity gate upstream of the platform's known-length stream.
    const FixedLength = (globalThis as typeof globalThis & {
      FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
    }).FixedLengthStream;
    // A known zero-length response can finish before the consumer reads it.
    // Validate upstream EOF first, otherwise unexpected bytes evade the gate.
    if (payload.size === 0) {
      const empty = body.getReader();
      try { await empty.read(); } finally { empty.releaseLock(); }
      return new Response(new Uint8Array(), { headers });
    }
    return new Response(FixedLength ? body.pipeThrough(new FixedLength(responseSize)) : body, { status, headers });
  } catch (error) {
    const code = !validReference ? "REFERENCE_INVALID_OR_EXPIRED" : binaryErrorCode(error);
    // Upstream auth errors are not a challenge to reauthenticate this bearer link.
    const status = !validReference ? 410 : code === "VERSION_CHANGED" ? 409 : code === "TRANSFER_TIMEOUT" ? 504 : code === "UPSTREAM_RATE_LIMITED" ? 429 : 502;
    trace.complete(false, code);
    headers.set("x-kdrive-trace-id", trace.traceId);
    headers.set("x-kdrive-error-code", code);
    headers.delete("content-length");
    headers.delete("content-disposition");
    headers.delete("etag");
    headers.delete("content-range");
    headers.delete("accept-ranges");
    headers.set("content-type", "text/plain; charset=utf-8");
    const message = status === 410 || status === 409
      ? "This binary reference is invalid, expired, or its pinned version is unavailable. Call kdrive_export_file for a fresh reference and compare resolved_version before continuing."
      : "The upstream binary download failed or timed out. This does not establish that the reference expired. Retry while valid, or request a fresh reference and compare resolved_version.";
    return new Response(request.method === "HEAD" ? null : `${code}: ${message} Trace: ${trace.traceId}`, { status, headers });
  }
}
