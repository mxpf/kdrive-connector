// Text mirror of tool results for hosts that only pass the text block to the model.
//
// Some MCP hosts (for example claude.ai) give the model the text content block but
// not structuredContent. Before this module, the text block was a one-line summary,
// so on those hosts the model could not see file names, file contents, digests, or
// the operation/undo tokens needed to finish a prepared change. The MCP spec
// recommends that a tool returning structuredContent also return the serialized
// data in a TextContent block; this keeps that copy compact and bounded.

export const TEXT_MIRROR_LIMITS = {
  /** Upper bound for the whole mirrored text, in characters. */
  totalChars: 200_000,
  /** Characters of a search preview repeated in a listing line. */
  previewChars: 240,
};

type ResultRecord = Record<string, unknown>;

function formatTimestamp(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  // kDrive reports seconds; tolerate milliseconds as well.
  const ms = value < 1e12 ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

function formatSize(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size.toFixed(size < 10 ? 1 : 0)} ${units[unit]}`;
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** One compact line per item: path · type · size · modified date, plus an optional preview. */
export function formatItemLine(item: unknown): string {
  if (!item || typeof item !== "object") return `- ${JSON.stringify(item)}`;
  const record = item as ResultRecord;
  const path = typeof record.path === "string" ? record.path
    : typeof record.name === "string" ? record.name : "(unnamed)";
  const parts = [
    path,
    typeof record.type === "string" ? record.type : undefined,
    formatSize(record.size),
    formatTimestamp(record.lastModifiedAt) ? `modified ${formatTimestamp(record.lastModifiedAt)}` : undefined,
    typeof record.status === "string" && record.status !== "ok" ? `status ${record.status}` : undefined,
  ].filter(Boolean);
  let line = `- ${parts.join(" · ")}`;
  if (typeof record.preview === "string" && record.preview && record.preview !== "Folder") {
    line += `\n  preview: ${oneLine(record.preview, TEXT_MIRROR_LIMITS.previewChars)}`;
  }
  return line;
}

/** Drop human-facing open links from a compact JSON copy; one link is already appended separately. */
function withoutOpenUrls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutOpenUrls);
  if (!value || typeof value !== "object") return value;
  const out: ResultRecord = {};
  for (const [key, item] of Object.entries(value as ResultRecord)) {
    if (key === "openUrl") continue;
    out[key] = withoutOpenUrls(item);
  }
  return out;
}

export function boundText(text: string, limit = TEXT_MIRROR_LIMITS.totalChars): string {
  if (text.length <= limit) return text;
  const note = `\n…[text copy truncated at ${limit.toLocaleString("en-US")} characters; the complete result is in structuredContent. Request a smaller page or range for the rest.]`;
  return text.slice(0, Math.max(0, limit - note.length)) + note;
}

/**
 * Builds the text mirror that follows the one-line summary.
 * Lists become one line per item; text file reads include the file text;
 * everything else becomes compact JSON without open links.
 */
export function mirrorResult(record: ResultRecord, operation: string): string {
  if (Array.isArray(record.items)) {
    const lines = record.items.map(formatItemLine);
    const footer = record.hasMore
      ? `More results: call again with cursor ${JSON.stringify(record.cursor ?? "")} and the same arguments.`
      : "End of results.";
    return [...lines, footer].join("\n");
  }
  if (operation === "read_file" && typeof record.content === "string") {
    const file = record.file && typeof record.file === "object" ? record.file as ResultRecord : {};
    const header = `Path: ${typeof file.path === "string" ? file.path : "(unknown)"}`
      + ` · ${record.byteLength} bytes · ${record.encoding}`
      + (record.textSource ? ` · text source ${record.textSource}` : "");
    if (record.encoding === "base64") return `${header}\nBase64 content is attached as a resource link and kept in structuredContent.`;
    return `${header}\n----- begin file text -----\n${record.content}\n----- end file text -----`;
  }
  return JSON.stringify(withoutOpenUrls(record));
}
