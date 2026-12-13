import { Buffer } from "node:buffer";
import { quotaErrorContent } from "./quota-errors.js";
import { TextPreviewUnavailableError } from "./errors.js";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  KDriveClient,
  normalizeKDrivePath,
  splitKDrivePath,
  type KDriveFile,
} from "./kdrive-client.js";
import {
  assertOperationPayload,
  assertRestorePayload,
  createOperationPayload,
  createRestorePayload,
  sha256Base64Url,
  signKDrivePayload,
  verifyKDrivePayload,
  type KDriveOperationAction,
  type OperationNonceStore,
  type OperationTokenPayload,
} from "./operation-token.js";
import {
  logOperationalError,
  logOperationalInfo,
  operationalErrorFields,
} from "./operational-logging.js";
import { validateName } from "./safety.js";
import { boundText, mirrorResult } from "./text-mirror.js";
import { registerBinaryTools, type BinaryToolConfig } from "./binary-tools.js";
import { registerPdfTools } from "./pdf-tools.js";
import type { PdfOcrRuntime } from "./pdf-ocr.js";
import type { PdfJobOptions } from "./pdf-jobs.js";

const DEFAULT_OPERATION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_UNDO_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const KDRIVE_RESULTS_UI_URI = "ui://kdrive/results-v4.html";
const KDRIVE_RESULTS_UI_LEGACY_URI = "ui://kdrive/results-v2.html";

const KDRIVE_RESULTS_UI = `
<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    body { margin: 0; padding: 10px; background: transparent; color: CanvasText; }
    #root { display: grid; gap: 4px; font-size: 13px; }
    .heading { font-weight: 650; padding: 2px 4px; }
    .folder, .more-note { color: color-mix(in srgb, CanvasText 65%, transparent); font-size: 12px; padding: 2px 4px; overflow-wrap: anywhere; }
    .folder { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .results { max-height: 300px; overflow-y: auto; overscroll-behavior: contain; }
    summary { cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 7px 0; }
    details { min-width: 0; }
    details[open] summary { white-space: normal; overflow-wrap: anywhere; }
    button:focus-visible, summary:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
    .more { justify-self: start; margin: 4px 0; }
    @media (max-width: 360px) { .item { gap: 6px; } }
    .item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: start; padding: 2px 4px; border-bottom: 1px solid color-mix(in srgb, CanvasText 10%, transparent); }
    .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
    .path, .preview { overflow-wrap: anywhere; margin: 2px 0 6px; color: color-mix(in srgb, CanvasText 68%, transparent); font-size: 12px; }
    button { appearance: none; border: 0; border-radius: 6px; padding: 7px 8px; background: transparent; color: inherit; font: inherit; font-size: 12px; font-weight: 650; cursor: pointer; }
    button:hover { background: color-mix(in srgb, CanvasText 12%, transparent); }
    .empty { padding: 12px; color: color-mix(in srgb, CanvasText 68%, transparent); }
  </style>
</head>
<body>
  <div id="root"><div class="empty">Loading kDrive results…</div></div>
  <script>
    const root = document.getElementById("root");
    let heightFrame;
    let lastSize = "";
    function notifyHeight() {
      cancelAnimationFrame(heightFrame);
      heightFrame = requestAnimationFrame(() => {
        const width = Math.max(1, Math.ceil(root.getBoundingClientRect().width));
        const height = Math.max(1, Math.ceil(root.getBoundingClientRect().height + 20));
        const nextSize = width + "x" + height;
        if (nextSize === lastSize) return;
        lastSize = nextSize;
        window.parent.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/size-changed",
          params: { width, height },
        }, "*");
        window.openai?.notifyIntrinsicHeight?.({ height });
      });
    }
    function render(output) {
      if (!Array.isArray(output?.items)) return;
      const items = output.items;
      root.replaceChildren();
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = "No kDrive results.";
        root.append(empty);
        notifyHeight();
        return;
      }
      const heading = document.createElement("div");
      heading.className = "heading";
      heading.textContent = items.length + (items.length === 1 ? " result" : " results") + (output.hasMore ? " on this page" : "");
      root.append(heading);
      const parentOf = item => typeof item.path === "string" ? item.path.slice(0, item.path.lastIndexOf("/")) || "/" : "";
      const parent = parentOf(items[0]);
      const sharedFolder = parent && items.every(item => parentOf(item) === parent) ? parent : "";
      if (sharedFolder) {
        const folder = document.createElement("div");
        folder.className = "folder";
        folder.textContent = sharedFolder;
        folder.title = sharedFolder;
        root.append(folder);
      }
      const list = document.createElement("div");
      list.className = "results";
      root.append(list);
      let visible = 0;
      const addRows = count => {
        for (const item of items.slice(visible, visible + count)) {
          const row = document.createElement("div");
          row.className = "item";
          const copy = document.createElement("details");
          const name = document.createElement("summary");
          name.className = "name";
          name.textContent = item.name || "kDrive item";
          name.title = item.path || item.name || "kDrive item";
          copy.append(name);
          if (item.path) {
            const detail = document.createElement("div");
            detail.className = "path";
            detail.textContent = item.path;
            copy.append(detail);
          }
          if (item.preview) {
            const preview = document.createElement("div");
            preview.className = "preview";
            preview.textContent = item.preview;
            copy.append(preview);
          }
          copy.addEventListener("toggle", notifyHeight);
          const open = document.createElement("button");
          open.type = "button";
          open.textContent = "Open ↗";
          open.setAttribute("aria-label", "Open " + (item.name || "item") + " in kDrive");
          // Only web links are actionable; file names/previews are always plain text.
          let href;
          try { const url = new URL(item.openUrl); if (url.protocol === "https:") href = url.href; } catch {}
          open.disabled = !href;
          open.addEventListener("click", () => {
            if (!href) return;
            if (window.openai?.openExternal) window.openai.openExternal({ href, redirectUrl: false });
            else window.open(href, "_blank", "noopener,noreferrer");
          });
          row.append(copy, open);
          list.append(row);
        }
        visible = Math.min(items.length, visible + count);
      };
      addRows(5);
      if (items.length > visible) {
        const more = document.createElement("button");
        more.type = "button";
        more.className = "more";
        const label = () => { more.textContent = "Show more (" + (items.length - visible) + " remaining)"; };
        label();
        more.addEventListener("click", () => {
          addRows(20);
          if (visible === items.length) more.remove(); else label();
          notifyHeight();
        });
        root.append(more);
      }
      if (output.hasMore) {
        const note = document.createElement("div");
        note.className = "more-note";
        note.textContent = "More results are available. Ask for the next page.";
        root.append(note);
      }
      notifyHeight();
    }
    new ResizeObserver(notifyHeight).observe(root);
    if (window.openai?.toolOutput) render(window.openai.toolOutput);
    window.addEventListener("message", (event) => {
      if (event.source !== window.parent) return;
      const message = event.data;
      if (message?.method === "ui/notifications/tool-result") render(message.params?.structuredContent);
    }, { passive: true });
    window.addEventListener("openai:set_globals", () => {
      render(window.openai?.toolOutput);
      notifyHeight();
    }, { passive: true });
    notifyHeight();
  </script>
</body>
</html>`.trim();

export interface KDriveToolConfig extends BinaryToolConfig {
  pdfOcrRuntime?: PdfOcrRuntime;
  pdfJobOptions?: PdfJobOptions;
  driveId: number;
  maxReadBytes: number;
  maxUploadBytes: number;
  operationSecret: string;
  nonceStore: OperationNonceStore;
  buildOpenUrl: (file: KDriveFile) => Promise<string> | string;
  connectionStatus: () => Promise<unknown>;
  operationTtlMs?: number;
  undoTtlMs?: number;
}

interface OpenLink {
  url: string;
  name: string;
  path?: string;
  mimeType?: string;
}

function collectOpenLinks(value: unknown, links: OpenLink[] = []): OpenLink[] {
  if (Array.isArray(value)) {
    for (const item of value) collectOpenLinks(item, links);
    return links;
  }
  if (!value || typeof value !== "object") return links;

  const record = value as Record<string, unknown>;
  if (typeof record.openUrl === "string") {
    links.push({
      url: record.openUrl,
      name: typeof record.name === "string" ? record.name : "kDrive item",
      ...(typeof record.path === "string" ? { path: record.path } : {}),
      ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
    });
  }
  for (const [key, item] of Object.entries(record)) {
    if (key !== "openUrl") collectOpenLinks(item, links);
  }
  return links;
}

// Text = one-line summary + a bounded, compact mirror of the result (see text-mirror.ts).
// Hosts such as claude.ai pass only the text block to the model, so the data, including
// opaque prepare/undo handles, must be readable there. structuredContent stays canonical.
function jsonContent(value: unknown, options: { materializeLinks?: boolean } = {}, operation = "") {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : { value };
  const summaries: Record<string, string> = {
    connection_status: "kDrive connection status retrieved.",
    get_file: "kDrive item details retrieved.",
    read_file: `File read (${record.byteLength} bytes, ${record.encoding}).`,
    digest_file: `SHA-256 digest computed (${record.byteLength} bytes).`,
    prepare_change: "Change prepared.",
    create_directory: "Folder created.",
    upload_file: "File uploaded.",
    overwrite_file: "File contents replaced.",
    rename: "Item renamed.",
    move: "Item moved.",
    trash: "Item moved to recoverable trash.",
    restore_from_trash: "Item restored.",
  };
  const items = Array.isArray(record.items) ? record.items : undefined;
  const folder = operation === "list_directory" ? ` from ${JSON.stringify(record.folder)}` : "";
  const summary = items
    ? `${items.length} ${operation === "search" ? "matching " : ""}${items.length === 1 ? "item" : "items"} returned${folder}.${record.hasMore ? " More results available." : ""}`
    : summaries[operation] ?? "kDrive operation completed.";
  const mirror = mirrorResult(record, operation);
  // Lists keep links in structuredContent/UI only. Singular results get one open link.
  const links = items ? [] : collectOpenLinks(value).slice(0, 1);
  const linkSection = links.length && !options.materializeLinks
    ? `\n[Open in kDrive](${links[0]!.url})` : "";
  return {
    structuredContent: record,
    content: [
      { type: "text" as const, text: boundText(`${summary}\n${mirror}${linkSection}`) },
      ...(options.materializeLinks ? links.map((link) => ({
        type: "resource_link" as const,
        uri: link.url,
        name: link.name,
        title: `Download ${link.name} from kDrive`,
        ...(link.path ? { description: link.path } : {}),
        ...(link.mimeType ? { mimeType: link.mimeType } : {}),
      })) : []),
    ],
  };
}

function errorContent(error: unknown, traceId?: string) {
  const quota = quotaErrorContent(error, traceId);
  if (quota) return quota;
  if (error instanceof TextPreviewUnavailableError) {
    const result = { error_code: error.code, message: error.message, next_tool: error.nextTool };
    return { isError: true, structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function tool<T>(
  operation: string,
  handler: () => Promise<T>,
  options: { materializeLinks?: boolean } = {},
) {
  const traceId = randomUUID();
  const startedAt = Date.now();
  return handler().then((value) => {
    logOperationalInfo({
      event: "kdrive.tool.completed",
      operation,
      traceId,
      durationMs: Date.now() - startedAt,
      ok: true,
    });
    return jsonContent(value, options, operation);
  }).catch((error: unknown) => {
    logOperationalError({
      event: "kdrive.tool.completed",
      operation,
      traceId,
      durationMs: Date.now() - startedAt,
      ok: false,
      ...operationalErrorFields(error),
    });
    return errorContent(error, traceId);
  });
}

function displayPath(file: KDriveFile): string {
  return normalizeKDrivePath(file.path ?? `/${file.name}`);
}

async function cleanItem(file: KDriveFile, config: KDriveToolConfig) {
  return {
    name: file.name,
    path: displayPath(file),
    type: file.type,
    status: file.status,
    size: file.size,
    mimeType: file.mime_type,
    lastModifiedAt: file.last_modified_at,
    openUrl: await config.buildOpenUrl(file),
  };
}

async function cleanItems(files: KDriveFile[], config: KDriveToolConfig) {
  return Promise.all(files.map((file) => cleanItem(file, config)));
}

async function resolveItem(
  client: KDriveClient,
  driveId: number,
  pathValue: string | undefined,
  options: { defaultToRoot?: boolean; requireDirectory?: boolean } = {},
): Promise<KDriveFile> {
  let file: KDriveFile;
  if (pathValue) file = await client.resolvePath(driveId, pathValue);
  else if (options.defaultToRoot) file = await client.getFile(driveId, 1);
  else throw new Error("Provide the item's kDrive path.");
  if (options.requireDirectory && file.type !== "dir") {
    throw new Error(`${displayPath(file)} is not a folder.`);
  }
  return file;
}

async function resolveDestination(
  client: KDriveClient,
  driveId: number,
  directoryPath?: string,
): Promise<KDriveFile> {
  return resolveItem(client, driveId, directoryPath, { defaultToRoot: true, requireDirectory: true });
}

async function resultAfterMutation(client: KDriveClient, config: KDriveToolConfig, fileId: number) {
  return cleanItem(await client.getFile(config.driveId, fileId), config);
}

function contentBytes(content: string, encoding: "utf8" | "base64"): Uint8Array {
  if (encoding === "utf8") {
    // TextEncoder replaces unpaired surrogates with U+FFFD, losing the original input.
    if (/[\uD800-\uDFFF]/u.test(content)) throw new Error("Invalid Unicode in file content.");
    return new TextEncoder().encode(content);
  }
  // Buffer silently ignores bad characters and truncates at misplaced padding.
  // Accept both alphabets, with optional padding and ASCII line wrapping.
  const compact = content.replace(/[ \t\r\n]/g, "");
  const urlSafe = /[-_]/.test(compact);
  const bytes = Buffer.from(compact, "base64");
  const standard = bytes.toString("base64");
  const canonical = urlSafe ? standard.replace(/\+/g, "-").replace(/\//g, "_") : standard;
  if ((content && !compact) || (compact !== canonical && compact !== canonical.replace(/=+$/, ""))) {
    throw new Error("Invalid base64 content. Re-encode the original bytes before retrying.");
  }
  return new Uint8Array(bytes);
}

function decodeText(bytes: Uint8Array): string {
  try {
    // Preserve an initial BOM for round trips. Never silently replace invalid bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("This file is not valid UTF-8. Export its original bytes and confirm the encoding before editing.");
  }
}

function assertUploadSize(bytes: Uint8Array, maxUploadBytes: number): void {
  if (bytes.byteLength > maxUploadBytes) {
    throw new Error(`Upload is ${bytes.byteLength} bytes; the connector limit is ${maxUploadBytes} bytes.`);
  }
}

function assertMutableItem(file: KDriveFile): void {
  if (file.id === 1) throw new Error("The kDrive root cannot be changed by this tool.");
}

async function previewFile(
  client: KDriveClient,
  config: KDriveToolConfig,
  file: KDriveFile,
  characters: number,
): Promise<{ preview?: string; previewTruncated?: boolean }> {
  if (file.type === "dir") return { preview: "Folder", previewTruncated: false };
  const metadataPreview = [
    file.mime_type ?? file.extension_type ?? "File",
    file.size === undefined ? undefined : `${file.size.toLocaleString("en-US")} bytes`,
  ].filter(Boolean).join(" · ");
  if (file.size !== undefined && file.size > config.maxReadBytes) {
    return { preview: metadataPreview, previewTruncated: false };
  }
  try {
    const result = await client.downloadText(config.driveId, file.id, {
      file,
      maxBytes: config.maxReadBytes,
    });
    const text = decodeText(result.bytes).replace(/\0/g, "").trim();
    if (!text) return { preview: metadataPreview, previewTruncated: false };
    return {
      preview: text.slice(0, characters),
      previewTruncated: text.length > characters,
    };
  } catch {
    return { preview: metadataPreview, previewTruncated: false };
  }
}

async function verifyPreparedOperation(
  client: KDriveClient,
  config: KDriveToolConfig,
  action: KDriveOperationAction,
  pathValue: string,
  operationToken: string,
): Promise<{ file: KDriveFile; payload: OperationTokenPayload }> {
  const payload = await verifyKDrivePayload(config.operationSecret, operationToken);
  assertOperationPayload(payload, action, config.driveId);
  const normalizedPath = normalizeKDrivePath(pathValue);
  if (normalizedPath !== payload.sourcePath) {
    throw new Error("The path does not match the prepared kDrive action.");
  }
  const file = await client.resolvePath(config.driveId, normalizedPath);
  if (file.id !== payload.sourceId || displayPath(file) !== payload.sourcePath) {
    throw new Error("The target changed after this kDrive action was prepared. Prepare it again.");
  }
  if (payload.sourceEtag && file.etag !== payload.sourceEtag) {
    throw new Error("The target changed after this kDrive action was prepared. Prepare it again.");
  }
  return { file, payload };
}

async function consumePreparedOperation(config: KDriveToolConfig, payload: OperationTokenPayload): Promise<void> {
  if (!await config.nonceStore.consume(payload.jti, Date.now())) {
    throw new Error("This prepared kDrive action was already used or expired. Prepare it again.");
  }
}

function logMutationFailure(
  action: "move" | "trash" | "restore",
  traceId: string,
  stage: string,
  error: unknown,
): void {
  logOperationalError({
    event: "kdrive.mutation.failed",
    action,
    traceId,
    stage,
    ...operationalErrorFields(error),
  });
}

const kdrivePath = z.string().min(1).max(4096);
const operationToken = z.string().min(40).max(4096);
const fileType = z.enum([
  "archive", "audio", "code", "diagram", "dir", "email", "file", "font", "form", "image", "model",
  "pdf", "presentation", "spreadsheet", "text", "unknown", "video",
]);
const resultItemSchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.string(),
  status: z.string().optional(),
  size: z.number().optional(),
  mimeType: z.string().optional(),
  lastModifiedAt: z.number().optional(),
  openUrl: z.string().url(),
  preview: z.string().optional(),
  previewTruncated: z.boolean().optional(),
});
const resultsUiMeta = {
  ui: { resourceUri: KDRIVE_RESULTS_UI_URI, visibility: ["model", "app"] },
  "openai/outputTemplate": KDRIVE_RESULTS_UI_URI,
  "openai/widgetAccessible": true,
  "openai/toolInvocation/invoking": "Searching kDrive…",
  "openai/toolInvocation/invoked": "kDrive results ready",
};

function kDriveResultsResource(uri: string): Record<string, unknown> {
  return {
    contents: [{
      uri,
      mimeType: "text/html;profile=mcp-app",
      text: KDRIVE_RESULTS_UI,
      _meta: {
        ui: {
          prefersBorder: true,
          domain: "https://kdrive-connector-mcp.maxpfennighaus.workers.dev",
          csp: { connectDomains: [], resourceDomains: [] },
        },
        "openai/widgetDescription": "A compact kDrive result list. Five rows initially; expand names for paths and previews, or show more results. Avoid repeating the list in the chat unless requested.",
        "openai/widgetPrefersBorder": true,
        "openai/widgetDomain": "https://kdrive-connector-mcp.maxpfennighaus.workers.dev",
        "openai/widgetCSP": {
          connect_domains: [],
          resource_domains: [],
          redirect_domains: [
            "https://kdrive-connector-mcp.maxpfennighaus.workers.dev",
            "https://ksuite.infomaniak.com",
          ],
        },
      },
    }],
  };
}

export function registerKDriveTools(
  server: Pick<McpServer, "registerTool">,
  client: KDriveClient,
  config: KDriveToolConfig,
): void {
  registerBinaryTools(server, client, config);
  registerPdfTools(server, client, config.driveId, config.pdfOcrRuntime, config.pdfJobOptions);
  const resourceServer = server as unknown as {
    registerResource: (
      name: string,
      uri: string,
      metadata: Record<string, never>,
      read: () => Promise<Record<string, unknown>>,
    ) => unknown;
  };
  resourceServer.registerResource(
    "kdrive-results",
    KDRIVE_RESULTS_UI_URI,
    {},
    async () => kDriveResultsResource(KDRIVE_RESULTS_UI_URI),
  );
  // Older ChatGPT clients may retain the previous resource URI after a connector update.
  // Keep the alias serving the current UI so stale clients recover without losing results.
  resourceServer.registerResource(
    "kdrive-results-v2-compatibility",
    KDRIVE_RESULTS_UI_LEGACY_URI,
    {},
    async () => kDriveResultsResource(KDRIVE_RESULTS_UI_LEGACY_URI),
  );

  resourceServer.registerResource(
    "kdrive-results-v3-compatibility",
    "ui://kdrive/results-v3.html",
    {},
    async () => kDriveResultsResource("ui://kdrive/results-v3.html"),
  );

  server.registerTool(
    "kdrive_connection_status",
    {
      title: "Check kDrive connection",
      description: "Use when the user asks whether kDrive is connected. Returns a concise status without internal IDs or credentials.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => tool("connection_status", config.connectionStatus),
  );

  server.registerTool(
    "kdrive_get_file",
    {
      title: "Get a kDrive file or folder",
      description: "Prefer this metadata-only action to identify or get details about a known kDrive file or folder without reading or materializing its contents. Use a natural path such as /Private/Invoices/report.pdf. Omit path only for the kDrive root. Do not use for Google Drive or local files.",
      inputSchema: { path: kdrivePath.optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path }) => tool("get_file", async () => cleanItem(
      await resolveItem(client, config.driveId, path, { defaultToRoot: true }),
      config,
    )),
  );

  server.registerTool(
    "kdrive_list_directory",
    {
      title: "List a kDrive folder",
      description: "Preferred action to list a known or conventional kDrive folder: pass its full natural path directly without first enumerating ancestors or searching. In this deployment only, my Inbox means /Private/00 Inbox and Private means /Private. Always respect an explicit user-provided path; investigate alternatives only if the conventional folder is missing. Omit directoryPath for the root and pass cursor only to continue a prior page.",
      inputSchema: z.strictObject({
        directoryPath: kdrivePath.optional().describe("Full natural folder path. In this deployment, my Inbox maps to /Private/00 Inbox and Private to /Private; an explicit user-provided path takes precedence. Omit only to list the root."),
        cursor: z.string().optional(),
        limit: z.number().int().min(5).max(1000).default(100),
      }, {
        error: issue => issue.code === "unrecognized_keys"
          ? "Unknown folder listing argument. Use directoryPath for the folder, with optional cursor and limit."
          : undefined,
      }),
      outputSchema: {
        folder: z.string(),
        items: z.array(resultItemSchema),
        cursor: z.string().optional(),
        hasMore: z.boolean(),
      },
      _meta: resultsUiMeta,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ directoryPath, cursor, limit }) => tool("list_directory", async () => {
      const directory = await resolveDestination(client, config.driveId, directoryPath);
      const page = await client.listDirectory(config.driveId, directory.id, { cursor, limit });
      return {
        folder: displayPath(directory),
        items: await cleanItems(page.data, config),
        cursor: page.cursor,
        hasMore: page.has_more ?? false,
      };
    }),
  );

  server.registerTool(
    "kdrive_search",
    {
      title: "Search kDrive files",
      description: "Use when the kDrive location is unknown or the user explicitly requests a filename/content search, optionally scoped to a known folder. For simply listing a known or conventional folder, use kdrive_list_directory directly instead. Returns paths, short connector-side previews, and Open in kDrive links; reuse sufficient previews without materializing files. Do not use for another storage service unless the user identifies kDrive.",
      inputSchema: {
        query: z.string().min(3).max(500),
        directoryPath: kdrivePath.optional(),
        queryScope: z.enum(["all", "content", "filename"]).default("all"),
        types: z.array(fileType).max(20).optional().describe(
          "Searches including dir filter each page locally. Follow the cursor while hasMore is true, even on an empty page.",
        ),
        includePreviews: z.boolean().default(true),
        previewCharacters: z.number().int().min(100).max(2000).default(400),
        previewLimit: z.number().int().min(1).max(10).default(5),
        cursor: z.string().optional(),
        limit: z.number().int().min(5).max(1000).default(50),
      },
      outputSchema: {
        query: z.string(),
        searchedFolder: z.string(),
        items: z.array(resultItemSchema),
        cursor: z.string().optional(),
        hasMore: z.boolean(),
      },
      _meta: resultsUiMeta,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({
      query,
      directoryPath,
      queryScope,
      types,
      includePreviews,
      previewCharacters,
      previewLimit,
      cursor,
      limit,
    }) => tool("search", async () => {
      const directory = directoryPath
        ? await resolveDestination(client, config.driveId, directoryPath)
        : undefined;
      const page = await client.search(config.driveId, query, {
        directoryId: directory?.id,
        queryScope,
        types,
        cursor,
        limit,
      });
      const items = await Promise.all(page.data.map(async (file, index) => ({
        ...await cleanItem(file, config),
        ...(includePreviews && index < previewLimit
          ? await previewFile(client, config, file, previewCharacters)
          : {}),
      })));
      return {
        query,
        searchedFolder: directory ? displayPath(directory) : "/",
        items,
        cursor: page.cursor,
        hasMore: page.has_more ?? false,
      };
    }),
  );

  server.registerTool(
    "kdrive_digest_file",
    {
      title: "Compute a kDrive file digest",
      description: "Compute SHA-256 of one file's original bytes by natural path, without returning contents or base64. Compare digest and byteLength from two results for duplicate audits. Reads up to the configured file-read limit; requires a stable file version and fails if it changes during the read. Never hashes converted text or treats an ETag as a checksum.",
      inputSchema: { path: kdrivePath },
      outputSchema: {
        path: z.string(),
        algorithm: z.literal("sha256"),
        digestEncoding: z.literal("base64url"),
        digest: z.string(),
        byteLength: z.number().int().nonnegative(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path }) => tool("digest_file", async () => {
      const file = await resolveItem(client, config.driveId, path);
      if (file.type === "dir") throw new Error("A folder cannot be digested. Choose a file.");
      if (!file.etag) throw new Error("The current file version is unavailable; no digest was produced.");
      if (file.size !== undefined && file.size > config.maxReadBytes) {
        throw new Error("The file exceeds the connector read limit; no digest was produced.");
      }
      const result = await client.download(config.driveId, file.id, { maxBytes: config.maxReadBytes });
      const digest = await sha256Base64Url(result.bytes);
      const current = await resolveItem(client, config.driveId, path);
      if (current.id !== file.id || current.etag !== file.etag || displayPath(current) !== displayPath(file)) {
        throw new Error("The file changed during the read; retry to compute its digest.");
      }
      return {
        path: displayPath(file),
        algorithm: "sha256" as const,
        digestEncoding: "base64url" as const,
        digest,
        byteLength: result.bytes.byteLength,
      };
    }),
  );

  server.registerTool(
    "kdrive_read_file",
    {
      title: "Read a kDrive file",
      description: "Use to read or summarize one known kDrive file by path. Use kdrive_get_file metadata for identification, and reuse connector-side previews when sufficient. Prefer text reads; for PDFs use kdrive_read_pdf for direct page-numbered extraction. For binary handoff to another tool, prefer kdrive_export_file. Base64 is only for small inline files, never large binary transport; it may require native download approval. Reuse an already materialized file within the task when available instead of requesting it again.",
      inputSchema: { path: kdrivePath, mode: z.enum(["text", "base64"]).default("text") },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path, mode }) => tool("read_file", async () => {
      const file = await resolveItem(client, config.driveId, path);
      if (file.type === "dir") throw new Error(`${displayPath(file)} is a folder, not a readable file.`);
      const result = mode === "text"
        ? await client.downloadText(config.driveId, file.id, { file, maxBytes: config.maxReadBytes })
        : await client.download(config.driveId, file.id, { maxBytes: config.maxReadBytes });
      return {
        file: await cleanItem(file, config),
        contentType: result.contentType,
        byteLength: result.bytes.byteLength,
        encoding: mode === "text" ? "utf8" : "base64",
        ...(mode === "text" && "textSource" in result ? { textSource: result.textSource } : {}),
        content: mode === "text" ? decodeText(result.bytes) : Buffer.from(result.bytes).toString("base64"),
      };
    }, { materializeLinks: mode === "base64" }),
  );

  server.registerTool(
    "kdrive_create_directory",
    {
      title: "Create a kDrive folder",
      description: "Use when the user asks to create a new folder at an exact kDrive path. Existing items are never replaced.",
      inputSchema: {
        path: kdrivePath.optional(),
        parentPath: kdrivePath.optional(),
        name: z.string().min(1).max(255).optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => tool("create_directory", async () => {
      const traceId = randomUUID();
      let stage = "validate_input";
      logOperationalInfo({
        event: "kdrive.create.begin",
        traceId,
        inputMode: input.path ? "path" : "parent_and_name",
        hasPath: Boolean(input.path),
        hasParentPath: Boolean(input.parentPath),
        hasName: Boolean(input.name),
        hasColor: Boolean(input.color),
      });

      try {
        if (input.path && (input.parentPath || input.name)) {
          throw new Error("Provide a full path, or a parent path and name, not both.");
        }
        const destination = input.path ? splitKDrivePath(input.path) : undefined;
        const name = validateName(destination?.name ?? input.name ?? "");
        const parentPath = destination?.parentPath ?? input.parentPath;

        stage = "resolve_parent";
        const parent = await resolveDestination(client, config.driveId, parentPath);
        logOperationalInfo({
          event: "kdrive.create.parent_resolved",
          traceId,
          parentType: parent.type === "dir" ? "dir" : "other",
        });

        stage = "infomaniak_request";
        logOperationalInfo({
          event: "kdrive.create.api_request",
          traceId,
          method: "POST",
          endpointTemplate: "/3/drive/{driveId}/files/{parentId}/directory",
          hasColor: Boolean(input.color),
        });
        const created = await client.createDirectory(config.driveId, parent.id, name, input.color, { traceId });

        stage = "build_mcp_result";
        const result = await cleanItem(created, config);
        logOperationalInfo({
          event: "kdrive.create.mcp_result",
          traceId,
          isError: false,
          itemType: result.type === "dir" ? "dir" : "other",
        });
        return result;
      } catch (error) {
        logOperationalError({
          event: "kdrive.create.exception",
          traceId,
          stage,
          ...operationalErrorFields(error),
        });
        logOperationalInfo({ event: "kdrive.create.mcp_result", traceId, isError: true, stage });
        throw error;
      }
    }),
  );

  server.registerTool(
    "kdrive_upload_file",
    {
      title: "Save a new file to kDrive",
      description: "Use for text and small inline files at an exact kDrive path. For existing binary assets (PDFs, EPUBs, images, archives, Office or generated files), prefer kdrive_upload_file_ref, then kdrive_upload_from_url. Do not route large binaries through base64 model context. Existing names fail safely unless the user requests an automatically renamed copy.",
      inputSchema: {
        path: kdrivePath.optional(),
        directoryPath: kdrivePath.optional(),
        fileName: z.string().min(1).max(255).optional(),
        content: z.string(),
        encoding: z.enum(["utf8", "base64"]).default("utf8"),
        conflict: z.enum(["error", "rename"]).default("error"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => tool("upload_file", async () => {
      if (input.path && (input.directoryPath || input.fileName)) {
        throw new Error("Provide a full path, or a destination folder and filename, not both.");
      }
      const destination = input.path ? splitKDrivePath(input.path) : undefined;
      const fileName = validateName(destination?.name ?? input.fileName ?? "");
      const directory = await resolveDestination(client, config.driveId, destination?.parentPath ?? input.directoryPath);
      const bytes = contentBytes(input.content, input.encoding);
      assertUploadSize(bytes, config.maxUploadBytes);
      return cleanItem(await client.upload(config.driveId, {
        bytes,
        directoryId: directory.id,
        fileName,
        conflict: input.conflict,
      }), config);
    }),
  );

  server.registerTool(
    "kdrive_prepare_change",
    {
      title: "Prepare a safe kDrive change",
      description: "Internal prerequisite for rename, move, overwrite, or trash. Resolve the exact paths and mint a short-lived target-bound token, then immediately call the matching write tool with the same readable arguments. Do not show the token or ask the user to copy it; the host supplies the normal approval UI for the write.",
      inputSchema: {
        action: z.enum(["rename", "move", "overwrite", "trash"]),
        path: kdrivePath,
        name: z.string().min(1).max(255).optional(),
        destinationPath: kdrivePath.optional(),
        content: z.string().optional(),
        encoding: z.enum(["utf8", "base64"]).default("utf8"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ action, path, name, destinationPath, content, encoding }) => tool("prepare_change", async () => {
      const file = await client.resolvePath(config.driveId, path);
      assertMutableItem(file);
      const sourcePath = displayPath(file);
      const ttlMs = config.operationTtlMs ?? DEFAULT_OPERATION_TTL_MS;
      const common = {
        action,
        driveId: config.driveId,
        sourceId: file.id,
        sourcePath,
        ...(file.etag ? { sourceEtag: file.etag } : {}),
      };
      let payload: OperationTokenPayload;
      let summary: string;

      if (action === "rename") {
        if (!name || destinationPath || content !== undefined) throw new Error("A rename requires only path and name.");
        const safeName = validateName(name);
        payload = createOperationPayload({ ...common, action, name: safeName }, ttlMs);
        summary = `Rename ${sourcePath} to ${safeName}?`;
      } else if (action === "move") {
        if (!destinationPath || name || content !== undefined) throw new Error("A move requires only path and destinationPath.");
        const destination = await resolveDestination(client, config.driveId, destinationPath);
        const resolvedDestinationPath = displayPath(destination);
        payload = createOperationPayload({
          ...common,
          action,
          destinationId: destination.id,
          destinationPath: resolvedDestinationPath,
        }, ttlMs);
        summary = `Move ${sourcePath} to ${resolvedDestinationPath}?`;
      } else if (action === "overwrite") {
        if (file.type === "dir") throw new Error(`${sourcePath} is a folder and cannot be overwritten.`);
        if (content === undefined || name || destinationPath) throw new Error("An overwrite requires only path, content, and encoding.");
        if (!file.etag) throw new Error("kDrive returned no current file version, so the connector refused to prepare an overwrite.");
        const bytes = contentBytes(content, encoding);
        assertUploadSize(bytes, config.maxUploadBytes);
        payload = createOperationPayload({
          ...common,
          action,
          contentDigest: await sha256Base64Url(bytes),
        }, ttlMs);
        summary = `Replace the contents of ${sourcePath}?`;
      } else {
        if (name || destinationPath || content !== undefined) throw new Error("Trash requires only path.");
        payload = createOperationPayload({ ...common, action }, ttlMs);
        summary = `Move ${sourcePath} to recoverable kDrive trash?`;
      }

      await config.nonceStore.issue(payload.jti, payload.expiresAt);
      return {
        prepared: true,
        action,
        summary,
        sourcePath,
        ...(payload.name ? { name: payload.name } : {}),
        ...(payload.destinationPath ? { destinationPath: payload.destinationPath } : {}),
        operationToken: await signKDrivePayload(config.operationSecret, payload),
        expiresAt: new Date(payload.expiresAt).toISOString(),
      };
    }),
  );

  server.registerTool(
    "kdrive_rename",
    {
      title: "Rename a kDrive item",
      description: "Rename one exact kDrive path. First call kdrive_prepare_change with action rename, then pass its opaque operationToken here with the same path and name. Never ask the user to handle the token.",
      inputSchema: { path: kdrivePath, name: z.string().min(1).max(255), operationToken },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ path, name, operationToken }) => tool("rename", async () => {
      const safeName = validateName(name);
      const { file, payload } = await verifyPreparedOperation(client, config, "rename", path, operationToken);
      if (payload.name !== safeName) throw new Error("The new name does not match the prepared kDrive action.");
      await consumePreparedOperation(config, payload);
      await client.rename(config.driveId, file.id, safeName);
      return resultAfterMutation(client, config, file.id);
    }),
  );

  server.registerTool(
    "kdrive_move",
    {
      title: "Move a kDrive item",
      description: "Move one exact kDrive path to one exact destination folder. First call kdrive_prepare_change with action move, then pass its opaque operationToken here. Never ask the user to handle the token.",
      inputSchema: { path: kdrivePath, destinationPath: kdrivePath, operationToken },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ path, destinationPath, operationToken }) => tool("move", async () => {
      const traceId = randomUUID();
      let stage = "verify_prepared_operation";
      logOperationalInfo({ event: "kdrive.mutation.begin", action: "move", traceId });
      try {
        const { file, payload } = await verifyPreparedOperation(client, config, "move", path, operationToken);
        stage = "resolve_destination";
        const destination = await resolveDestination(client, config.driveId, destinationPath);
        stage = "validate_destination_binding";
        if (payload.destinationId !== destination.id || payload.destinationPath !== displayPath(destination)) {
          throw new Error("The destination does not match the prepared kDrive action.");
        }
        stage = "consume_operation_nonce";
        await consumePreparedOperation(config, payload);
        stage = "infomaniak_request";
        await client.move(config.driveId, file.id, destination.id, { traceId });
        stage = "read_mutation_result";
        const result = await resultAfterMutation(client, config, file.id);
        logOperationalInfo({ event: "kdrive.mutation.succeeded", action: "move", traceId });
        return result;
      } catch (error) {
        logMutationFailure("move", traceId, stage, error);
        throw error;
      }
    }),
  );

  server.registerTool(
    "kdrive_overwrite_file",
    {
      title: "Replace a kDrive file's contents",
      description: "Replace one existing kDrive file with exact content. First call kdrive_prepare_change with action overwrite and the same content. The connector privately enforces the prepared file version and content digest; never ask the user for an ETag or token.",
      inputSchema: {
        path: kdrivePath,
        content: z.string(),
        encoding: z.enum(["utf8", "base64"]).default("utf8"),
        operationToken,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ path, content, encoding, operationToken }) => tool("overwrite_file", async () => {
      const { file, payload } = await verifyPreparedOperation(client, config, "overwrite", path, operationToken);
      if (file.type === "dir") throw new Error(`${displayPath(file)} is a folder and cannot be overwritten.`);
      if (!file.etag || !payload.sourceEtag) throw new Error("The current file version is unavailable.");
      const bytes = contentBytes(content, encoding);
      assertUploadSize(bytes, config.maxUploadBytes);
      if (payload.contentDigest !== await sha256Base64Url(bytes)) {
        throw new Error("The replacement content does not match the prepared kDrive action.");
      }
      await consumePreparedOperation(config, payload);
      await client.upload(config.driveId, { bytes, fileId: file.id, etag: payload.sourceEtag });
      return resultAfterMutation(client, config, file.id);
    }),
  );

  server.registerTool(
    "kdrive_trash",
    {
      title: "Move a kDrive item to trash",
      description: "Move one exact kDrive path to recoverable trash. First call kdrive_prepare_change with action trash, then pass its opaque operationToken here. This never permanently deletes the item.",
      inputSchema: { path: kdrivePath, operationToken },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ path, operationToken }) => tool("trash", async () => {
      const traceId = randomUUID();
      let stage = "verify_prepared_operation";
      logOperationalInfo({ event: "kdrive.mutation.begin", action: "trash", traceId });
      try {
        const { file, payload } = await verifyPreparedOperation(client, config, "trash", path, operationToken);
        const trashedPath = displayPath(file);
        stage = "resolve_restore_destination";
        const originalParent = await resolveDestination(
          client,
          config.driveId,
          splitKDrivePath(trashedPath).parentPath,
        );
        stage = "create_undo_token";
        const undoPayload = createRestorePayload({
          driveId: config.driveId,
          fileId: file.id,
          destinationDirectoryId: originalParent.id,
          originalPath: trashedPath,
        }, config.undoTtlMs ?? DEFAULT_UNDO_TTL_MS);
        const undoToken = await signKDrivePayload(config.operationSecret, undoPayload);
        stage = "consume_operation_nonce";
        await consumePreparedOperation(config, payload);
        stage = "infomaniak_request";
        await client.trash(config.driveId, file.id, { traceId });
        logOperationalInfo({ event: "kdrive.mutation.succeeded", action: "trash", traceId });
        return {
          trashedPath,
          recoverable: true,
          undoToken,
          undoAvailableUntil: new Date(undoPayload.expiresAt).toISOString(),
        };
      } catch (error) {
        logMutationFailure("trash", traceId, stage, error);
        throw error;
      }
    }),
  );

  server.registerTool(
    "kdrive_restore_from_trash",
    {
      title: "Undo a kDrive trash action",
      description: "Restore a recoverable item using the opaque undoToken returned by kdrive_trash. Keep the token internal and report the restored path, not implementation identifiers.",
      inputSchema: { undoToken: operationToken },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ undoToken }) => tool("restore_from_trash", async () => {
      const traceId = randomUUID();
      let stage = "verify_undo_token";
      try {
        const payload = await verifyKDrivePayload(config.operationSecret, undoToken);
        assertRestorePayload(payload, config.driveId);
        stage = "infomaniak_request";
        await client.restore(config.driveId, payload.fileId, payload.destinationDirectoryId, { traceId });
        stage = "read_mutation_result";
        const result = await resultAfterMutation(client, config, payload.fileId);
        logOperationalInfo({ event: "kdrive.mutation.succeeded", action: "restore", traceId });
        return result;
      } catch (error) {
        logMutationFailure("restore", traceId, stage, error);
        throw error;
      }
    }),
  );
}
