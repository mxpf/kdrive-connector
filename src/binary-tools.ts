import { quotaErrorContent } from "./quota-errors.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BINARY_MAX_BYTES, BINARY_TIMEOUT_MS, BinaryTransferError, fetchBinarySource, hashBinary, sourceSize, type BinaryExportReference } from "./binary-transport.js";
import type { KDriveClient, KDriveFile } from "./kdrive-client.js";
import { splitKDrivePath } from "./kdrive-client.js";
import { validateName } from "./safety.js";
import { binaryErrorCode, binaryTrace } from "./binary-diagnostics.js";
import { BinaryDigestCache, assertVerifiedDigest, withinDigestCacheDeadline, type BinaryDigestStore, type Digest } from "./binary-digest-cache.js";
import { DEFAULT_BINARY_SOURCE_HOSTS } from "./binary-source-hosts.js";
import type { BinaryUploadSlot } from "./binary-upload-slot.js";
export { DEFAULT_BINARY_SOURCE_HOSTS } from "./binary-source-hosts.js";

export interface BinaryToolConfig {
  // Trusted server configuration, never an MCP argument. Remote stores must be
  // scoped to the authenticated owner and drive before being supplied here.
  digestCache?: BinaryDigestStore;
  driveId: number;
  maxBinaryBytes?: number;
  binarySourceHosts?: readonly string[];
  buildBinaryExport?: (file: KDriveFile, versionId: number | string, digest: { size_bytes: number; sha256: string; trace_id?: string }) => Promise<BinaryExportReference>;
  // Remote only: mints a single-use HTTPS PUT slot (see binary-upload-slot.ts).
  buildBinaryUpload?: (target: { directoryId: number; path: string; fileName: string }, expected: { size_bytes: number; sha256: string; trace_id?: string }) => Promise<BinaryUploadSlot>;
  buildOpenUrl: (file: KDriveFile) => Promise<string> | string;
}

export async function uploadedBinaryResult(result: { file: KDriveFile; size_bytes: number; sha256: string }, path: string, buildOpenUrl: BinaryToolConfig["buildOpenUrl"]) {
  let openUrl: string | undefined;
  try { openUrl = await buildOpenUrl(result.file); } catch { /* The upload is already committed. */ }
  return {
    status: "uploaded", path: result.file.path ?? path, file_name: result.file.name,
    mime_type: result.file.mime_type ?? "application/octet-stream",
    size_bytes: result.size_bytes, sha256: result.sha256, resolved_version: result.file.etag ?? null,
    ...(openUrl ? { openUrl } : { warning_code: "OPEN_URL_UNAVAILABLE", warning: "Upload succeeded; its display link is unavailable. Do not repeat the upload." }),
  };
}

export function registerBinaryTools(server: Pick<McpServer, "registerTool">, client: KDriveClient, config: BinaryToolConfig) {
  const digestCache = config.digestCache ?? new BinaryDigestCache();
  const maxBytes = config.maxBinaryBytes ?? BINARY_MAX_BYTES;
  const expected = {
    expected_size: z.number().int().positive().max(maxBytes).optional(),
    expected_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  };
  const path = z.string().min(1).max(4096).describe("Exact natural kDrive path including the destination filename; existing files are never overwritten.");
  const run = async <T extends Record<string, unknown>>(operation: string, fn: (trace: ReturnType<typeof binaryTrace>) => Promise<T>) => {
    const trace = binaryTrace(operation);
    try {
      const result = { ...await fn(trace), trace_id: trace.traceId };
      trace.complete(true);
      return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      const quota = quotaErrorContent(error, trace.traceId);
      if (quota) { trace.complete(false, "CLOUDFLARE_QUOTA_EXCEEDED"); return quota; }
      const code = binaryErrorCode(error);
      trace.complete(false, code);
      // Hosts may normalize error_code to INVALID_ARGUMENT. Preserve the
      // connector's classification under its own namespaced diagnostic key.
      const result = { error_code: code, binary_error_code: code, trace_id: trace.traceId, stage: trace.stage,
        message: error instanceof BinaryTransferError ? error.message : "Binary transfer failed. No source credentials are included in this error. Check the destination before retrying an upload." };
      return { isError: true, structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    }
  };
  const upload = async (input: { path: string; source_url: string; expected_size?: number; expected_sha256?: string }, trace: ReturnType<typeof binaryTrace>) => {
    const signal = AbortSignal.timeout(BINARY_TIMEOUT_MS);
    const destination = splitKDrivePath(input.path);
    const name = validateName(destination.name);
    const parent = await client.resolvePath(config.driveId, destination.parentPath, signal);
    if (parent.type !== "dir") throw new BinaryTransferError("Binary upload destination must be an existing folder.");
    trace.progress("source_fetch");
    const response = await fetchBinarySource(input.source_url, config.binarySourceHosts ?? DEFAULT_BINARY_SOURCE_HOSTS, signal);
    try {
      const size = sourceSize(response, input.expected_size, maxBytes);
      const result = await client.uploadBinary(config.driveId, {
        body: response.body!, size, fileName: name, directoryId: parent.id,
        expectedSha256: input.expected_sha256, signal,
        onProgress: trace.progress,
      });
      trace.progress("presentation", result.size_bytes);
      return await uploadedBinaryResult(result, input.path, config.buildOpenUrl);
    } finally { await response.body?.cancel().catch(() => undefined); }
  };

  server.registerTool("kdrive_export_file", {
    title: "Export a kDrive binary file reference",
    description: "Primary download action for known PDFs, EPUBs, images, Office documents, archives and other binaries, including files larger than the 2 MiB inline read limit (up to the configured binary limit, normally 100 MiB). Pins the current version and returns filename, MIME, size, version, SHA-256, expires_at, a five-minute HTTPS download_url serving raw bytes, and an MCP resource link. Do not use openUrl or inline base64 as binary transport. Pass the URL only to tools accepting raw HTTPS; otherwise use the host's supported streamed local-file/materialization bridge and native file adapter. A URL/resource link is not automatically a ChatGPT file_id or Adobe asset. For Adobe, require an available host file-import adapter before exporting; if none exists, report the host limitation instead of retrying URLs or inventing IDs. Refresh expired references by calling this action again and compare resolved_version before continuing. The URL is a private bearer capability: never publish it. Export does not modify kDrive.",
    inputSchema: { path: z.string().min(1).max(4096) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ path }) => {
    const result = await run("kdrive_export_file", async (trace) => {
      if (!config.buildBinaryExport) throw new BinaryTransferError("Binary export requires the HTTPS remote connector; this stdio server has no public download endpoint.");
      const signal = AbortSignal.timeout(BINARY_TIMEOUT_MS);
      const { file, versionId } = await client.resolveBinaryVersion(config.driveId, path, signal);
      if (typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxBytes) throw new BinaryTransferError("Binary export exceeds the configured limit or has invalid size metadata.");
      const identity = { driveId: config.driveId, fileId: file.id, versionId, size: file.size };
      let digest: Digest | undefined;
      try {
        digest = await withinDigestCacheDeadline(() => digestCache.get(identity), signal);
        if (digest) assertVerifiedDigest(identity, digest);
      } catch {
        signal.throwIfAborted();
        digest = undefined;
        trace.cacheUnavailable("read");
      }
      trace.digestCache(Boolean(digest), digest ? file.size : 0);
      if (!digest) {
        trace.progress("download");
        const response = await client.downloadVersionStream(config.driveId, file.id, versionId, signal);
        digest = await hashBinary(response.body!, maxBytes, signal);
        if (digest.size_bytes !== file.size) throw new BinaryTransferError("Pinned version size does not match resolved metadata.", "INTEGRITY_MISMATCH");
        // downloadVersionStream checks the version both before and after reading.
        // A failed/interrupted read never populates this cache.
        // Cache storage is optional: failure must not turn a verified export
        // into an error or cause permission/version checks to be skipped.
        const verifiedDigest = digest;
        try { await withinDigestCacheDeadline(() => digestCache.set(identity, verifiedDigest), signal); }
        catch { signal.throwIfAborted(); trace.cacheUnavailable("write"); }
      }
      signal.throwIfAborted();
      trace.progress("reference", digest.size_bytes);
      return { ...await config.buildBinaryExport(file, versionId, { ...digest, trace_id: trace.traceId }) };
    });
    if (result.isError || !("structuredContent" in result) || !result.structuredContent) return result;
    const ref = result.structuredContent;
    if (!("download_url" in ref)) return result;
    return { ...result, content: [...result.content, {
      type: "resource_link" as const, uri: ref.download_url, name: ref.file_name, mimeType: ref.mime_type,
      size: ref.size_bytes, description: "Raw bytes of the pinned kDrive version; expires in five minutes.",
    }] };
  });
  server.registerTool("kdrive_upload_file_ref", {
    title: "Upload a ChatGPT file to kDrive",
    description: "Preferred binary upload for a generated conversation file or attachment (PNG, PDF, EPUB, ZIP, images, Office and other files). Select the existing file using the host's file-parameter mechanism. The host resolves that selection to a file object before calling this server; do not manually construct an object, download URL, or base64 payload. A host may expose a string selection handle to the model: follow that host's file-input instructions, not the raw server object schema. The server cannot resolve a bare local path, sandbox URI, or file ID itself. If host resolution fails, stop instead of trying alternate string spellings. Streams bytes to the exact destination; no overwrite or automatic rename.",
    inputSchema: {
      path,
      file_ref: z.object({ download_url: z.string().min(1).max(16384), file_id: z.string().min(1), mime_type: z.string().optional(), file_name: z.string().optional() }),
      ...expected,
    },
    _meta: { "openai/fileParams": ["file_ref"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ file_ref, ...input }) => run("kdrive_upload_file_ref", (trace) => upload({ ...input, source_url: file_ref.download_url }, trace)));
  server.registerTool("kdrive_create_upload", {
    title: "Reserve a one-time kDrive upload",
    description: "Binary upload for hosts that cannot supply a native file object, such as Claude: use this when you have the file on disk in a shell that can make HTTPS requests. Reserves a single-use slot for one file the user asked to save; nothing is written yet. Supply the exact destination path, byte size and SHA-256 of the file. Then send the raw bytes in one HTTP PUT to upload_url, for example: curl --fail-with-body -T FILE -H \"Content-Type: application/octet-stream\" UPLOAD_URL. The PUT's JSON response reports the saved file; a mismatched size or digest is rejected before the file is finalized. Never paste file bytes or base64 into a tool call. Upload within ten minutes. The destination folder must exist; an existing file is never overwritten. upload_url is a private capability: never show or store it.",
    inputSchema: { path, size: z.number().int().positive().max(maxBytes).describe("Exact byte length of the file."), sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).describe("SHA-256 of the file, as 64 hexadecimal characters.") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => run("kdrive_create_upload", async (trace) => {
    if (!config.buildBinaryUpload) throw new BinaryTransferError("Upload slots require the HTTPS remote connector; this stdio server has no public upload endpoint.");
    const signal = AbortSignal.timeout(BINARY_TIMEOUT_MS);
    const destination = splitKDrivePath(input.path);
    const fileName = validateName(destination.name);
    const parent = await client.resolvePath(config.driveId, destination.parentPath, signal);
    if (parent.type !== "dir") throw new BinaryTransferError("Binary upload destination must be an existing folder.");
    trace.progress("reference", input.size);
    return { status: "upload_slot_ready", ...await config.buildBinaryUpload(
      { directoryId: parent.id, path: `${destination.parentPath === "/" ? "" : destination.parentPath}/${fileName}`, fileName },
      { size_bytes: input.size, sha256: input.sha256.toLowerCase(), trace_id: trace.traceId }) };
  }));
  server.registerTool("kdrive_upload_from_url", {
    title: "Upload a binary HTTPS asset to kDrive",
    description: "Fallback when no native host file reference is available. Streams the exact source response from an administrator-approved HTTPS download host to a conflict-safe kDrive upload. Supply expected_size and expected_sha256 when available; mismatch cancels before finalization. Requires a known size (Content-Length or expected_size). Never substitutes another file or overwrites a destination.",
    inputSchema: { path, source_url: z.string().min(1).max(16384), ...expected },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => run("kdrive_upload_from_url", (trace) => upload(input, trace)));
}
