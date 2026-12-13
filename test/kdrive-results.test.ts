import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { KDriveClient } from "../src/kdrive-client.js";
import { registerKDriveTools } from "../src/kdrive-tools.js";
import { TextPreviewUnavailableError } from "../src/errors.js";
import { generateOperationSecret, MemoryOperationNonceStore } from "../src/operation-token.js";

type Result = { content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, any>; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;

test("missing PDF previews provide a structured export recovery action", async () => {
  const h = fixture();
  h.client.downloadText = async () => { throw new TextPreviewUnavailableError(); };
  const result = await h.run("read_file", { path: h.file.path, mode: "text" });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.error_code, "TEXT_PREVIEW_UNAVAILABLE");
  assert.equal(result.structuredContent?.next_tool, "kdrive_export_file");
  assert.deepEqual(JSON.parse(result.content[0].text!), result.structuredContent);
});
test("missing PDF previews prefer direct connector extraction when identified as PDF", async () => {
  const h = fixture();
  h.client.downloadText = async () => { throw new TextPreviewUnavailableError("kdrive_read_pdf"); };
  const result = await h.run("read_file", { path: h.file.path, mode: "text" });
  assert.equal(result.structuredContent?.next_tool, "kdrive_read_pdf");
});
function fixture(bytes = Buffer.from("hello"), server?: McpServer) {
  const file = { id: 2, path: "/Private/test.md", name: "test.md", type: "file", size: bytes.length, etag: "private-version" };
  const folder = { id: 100, path: "/Private", name: "Private", type: "dir" };
  const calls: string[] = [];
  let changed = false;
  const client = {
    resolvePath: async (_drive: number, path: string) => ({ ...(path === folder.path ? folder : file), ...(changed ? { etag: "new-version" } : {}) }),
    getFile: async (_drive: number, id: number) => id === 1 ? { id: 1, path: "/", name: "", type: "dir" } : { ...file },
    download: async (_drive: number, _id: number, options: { maxBytes: number }) => {
      calls.push("download");
      assert.equal(options.maxBytes, 100_000);
      if (bytes.length > options.maxBytes) throw new Error("Read limit exceeded.");
      return { bytes, contentType: "application/octet-stream" };
    },
    downloadText: async () => { calls.push("downloadText"); return { bytes, contentType: "text/plain", textSource: "raw" }; },
    listDirectory: async () => ({ data: Array.from({ length: 63 }, (_, i) => ({ ...file, id: i + 2, name: `file-${i}.md`, path: `/Private/file-${i}.md` })), cursor: "next-page", has_more: true }),
    search: async () => ({ data: [file], has_more: false }),
    upload: async (_drive: number, options: any) => { calls.push("upload"); assert.equal(options.etag, "private-version"); return file; },
  };
  const handlers = new Map<string, Handler>();
  const definitions = new Map<string, any>();
  registerKDriveTools(server ?? { registerResource() {}, registerTool(name: string, definition: unknown, handler: Handler) { handlers.set(name, handler); definitions.set(name, definition); } } as unknown as McpServer,
    client as unknown as KDriveClient, {
      driveId: 42, maxReadBytes: 100_000, maxUploadBytes: 100_000,
      operationSecret: generateOperationSecret(), nonceStore: new MemoryOperationNonceStore(),
      buildOpenUrl: f => `https://example.test/open/${f.id}`, connectionStatus: async () => ({ connected: true }),
    });
  return { file, client, calls, definitions, change: () => { changed = true; }, run: (name: string, args: Record<string, unknown> = {}) => handlers.get(`kdrive_${name}`)!(args) };
}

function text(result: Result) { return result.content.filter(c => c.type === "text").map(c => c.text).join("\n"); }

test("text reads mirror the file text for text-only hosts; base64 keeps bytes out of text", async () => {
  const body = "0123456789abcdefghij\n".repeat(1707).slice(0, 35_000);
  const f = fixture(Buffer.from(body));
  const result = await f.run("read_file", { path: f.file.path, mode: "text" });
  assert.equal(result.structuredContent?.content, body);
  assert.ok(text(result).includes(body));
  assert.match(text(result), /^File read \(35000 bytes, utf8\)\.\nPath: \/Private\/test\.md/);
  assert.equal((text(result).match(/Open in kDrive/g) ?? []).length, 1);
  const binary = await f.run("read_file", { path: f.file.path, mode: "base64" });
  assert.equal(binary.structuredContent?.content, Buffer.from(body).toString("base64"));
  assert.deepEqual(binary.content.map(c => c.type), ["text", "resource_link"]);
  assert.ok(text(binary).length < 300);
  assert.ok(!text(binary).includes(Buffer.from(body).toString("base64").slice(0, 100)));
  // Reproduce the old formatter for a deterministic before/after measurement.
  const oldText = JSON.stringify(result.structuredContent, null, 2) + "\n\nClickable kDrive links (preserve these exact Markdown links in the user-facing response):\n- [Open test.md in kDrive](https://example.test/open/2)";
  const oldResult = { structuredContent: result.structuredContent, content: [{ type: "text", text: oldText }] };
  console.info("PAYLOAD_MEASUREMENT", JSON.stringify({ fixture: "35000-byte-text", beforeBytes: Buffer.byteLength(JSON.stringify(oldResult)), afterBytes: Buffer.byteLength(JSON.stringify(result)), beforeTextChars: oldText.length, afterTextChars: text(result).length }));
});

test("text reads reject damaged UTF-8 and leave original bytes available", async () => {
  for (const bytes of [Buffer.from([0x63, 0x61, 0x66, 0xe9]), Buffer.from([0xe2, 0x82])]) {
    const f = fixture(bytes);
    const result = await f.run("read_file", { path: f.file.path, mode: "text" });
    assert.equal(result.isError, true);
    assert.match(text(result), /UTF-8/);
    assert.equal(result.structuredContent?.content, undefined);
    const search = await f.run("search", { query: "test", includePreviews: true, previewLimit: 1, previewCharacters: 50 });
    assert.doesNotMatch(search.structuredContent?.items[0].preview, /\uFFFD/);
    const original = await f.run("read_file", { path: f.file.path, mode: "base64" });
    assert.equal(original.structuredContent?.content, bytes.toString("base64"));
  }
});

test("valid UTF-8 preserves accents, combining marks, BOM and line endings", async () => {
  const body = "\ufeffcafé\r\ncafe\u0301 Ātmabodha आत्मा \uFFFD\n";
  const f = fixture(Buffer.from(body));
  const result = await f.run("read_file", { path: f.file.path, mode: "text" });
  assert.equal(result.structuredContent?.content, body);
});

test("invalid base64 cannot upload or prepare an overwrite", async () => {
  for (const content of ["%%%", "Z", "QQ=", "QR==", "QQ==junk", "QQ===", "AA+_", "YWJj!", "   "]) {
    const f = fixture();
    const args = { path: f.file.path, content, encoding: "base64" };
    const upload = await f.run("upload_file", args);
    assert.equal(upload.isError, true);
    assert.equal(f.calls.includes("upload"), false);
    const prepare = await f.run("prepare_change", { ...args, action: "overwrite" });
    assert.equal(prepare.isError, true);
    assert.match(text(prepare), /base64/i);
  }
});

test("a failed overwrite preserves the file and leaves approval available for the exact original bytes", async () => {
  for (const [encoding, good, bad] of [
    ["utf8", "\ufeffCafé 📖\r\nआत्मा\n", "\uD800"],
    ["utf8", "reader", "\uDC00"],
    ["base64", "QQ==", "QQ==garbage"],
  ]) {
    const f = fixture();
    const args = { path: f.file.path, action: "overwrite", content: good, encoding };
    const prepared = await f.run("prepare_change", args);
    assert.ok(!prepared.isError);
    const operationToken = prepared.structuredContent?.operationToken;
    const invalid = await f.run("overwrite_file", { ...args, operationToken, content: bad });
    assert.equal(invalid.isError, true);
    assert.match(text(invalid), /Unicode|base64/i);
    assert.ok(!f.calls.includes("upload"));
    let saved: Uint8Array | undefined;
    f.client.upload = async (_drive, options) => { saved = options.bytes; return f.file; };
    const written = await f.run("overwrite_file", { ...args, operationToken });
    assert.ok(!written.isError);
    assert.ok(saved);
    assert.deepEqual(Buffer.from(saved), Buffer.from(good, encoding === "utf8" ? "utf8" : "base64"));
  }
});

test("equivalent padded, wrapped and URL-safe base64 preserve identical bytes", async () => {
  for (const content of ["+/8=", "+/8", "+/\r\n8=", "-_8", "-_8="]) {
    const f = fixture();
    const args = { path: f.file.path, action: "overwrite", content, encoding: "base64" };
    const prepared = await f.run("prepare_change", args);
    assert.ok(!prepared.isError);
    const written = await f.run("overwrite_file", {
      ...args, content: "+/8=", operationToken: prepared.structuredContent?.operationToken,
    });
    assert.ok(!written.isError);
    assert.ok(f.calls.includes("upload"));
  }
});

test("directory/search mirror every item and the cursor in text, keeping open links structured-only", async () => {
  const f = fixture();
  const result = await f.run("list_directory", { directoryPath: "/Private", limit: 100 });
  assert.equal(result.structuredContent?.items.length, 63);
  assert.equal(result.structuredContent?.cursor, "next-page");
  assert.match(text(result), /63 items returned.*More results/);
  for (let i = 0; i < 63; i++) assert.ok(text(result).includes(`- /Private/file-${i}.md · file`), `item ${i}`);
  assert.match(text(result), /cursor "next-page"/);
  assert.ok(!text(result).includes("https://"));
  assert.ok(!text(result).includes("private-version"));
  assert.ok(result.structuredContent?.items.every((i: any) => i.openUrl));
  const oldText = JSON.stringify(result.structuredContent, null, 2) + "\n\nClickable kDrive links (preserve these exact Markdown links in the user-facing response):\n" + result.structuredContent!.items.map((i: any) => `- [Open ${i.name} in kDrive](${i.openUrl})`).join("\n");
  console.info("PAYLOAD_MEASUREMENT", JSON.stringify({ fixture: "63-item-list", beforeBytes: Buffer.byteLength(JSON.stringify({ structuredContent: result.structuredContent, content: [{ type: "text", text: oldText }] })), afterBytes: Buffer.byteLength(JSON.stringify(result)), beforeTextChars: oldText.length, afterTextChars: text(result).length }));
  const search = await f.run("search", { query: "test", includePreviews: true, previewLimit: 5, previewCharacters: 400 });
  assert.equal(search.structuredContent?.items[0].preview, "hello");
  assert.match(text(search), /- \/Private\/test\.md · file · 5 B\n  preview: hello/);
  assert.match(text(search), /End of results\./);
});

test("prepare exposes its token to text-only hosts and overwrite enforces content/version/replay bindings", async () => {
  const f = fixture();
  const args = { action: "overwrite", path: f.file.path, content: "replacement", encoding: "utf8" };
  const prepared = await f.run("prepare_change", args);
  const token = prepared.structuredContent?.operationToken;
  assert.equal(typeof token, "string");
  assert.match(text(prepared), /^Change prepared\./);
  assert.ok(text(prepared).includes(token));
  assert.ok(!text(prepared).includes("private-version"));
  const mismatch = await f.run("overwrite_file", { ...args, content: "different", operationToken: token });
  assert.equal(mismatch.isError, true);
  assert.ok(!f.calls.includes("upload"));
  const written = await f.run("overwrite_file", { ...args, operationToken: token });
  assert.ok(!written.isError);
  assert.match(text(written), /^File contents replaced\./);
  assert.ok(!JSON.stringify(written).includes("private-version"));
  const replay = await f.run("overwrite_file", { ...args, operationToken: token });
  assert.equal(replay.isError, true);
  const next = await f.run("prepare_change", args);
  f.change();
  const stale = await f.run("overwrite_file", { ...args, operationToken: next.structuredContent?.operationToken });
  assert.equal(stale.isError, true);
  assert.equal(f.calls.filter(c => c === "upload").length, 1);
});

test("digest hashes original binary bytes, including empty files, with no contents or internal version", async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from([0, 255, 128, 13, 10])]) {
    const f = fixture(bytes);
    const result = await f.run("digest_file", { path: f.file.path });
    assert.deepEqual(result.structuredContent, { path: f.file.path, algorithm: "sha256", digestEncoding: "base64url", digest: createHash("sha256").update(bytes).digest("base64url"), byteLength: bytes.length });
    assert.deepEqual(f.calls, ["download"]);
    assert.ok(!JSON.stringify(result).includes("private-version"));
    assert.equal(f.definitions.get("kdrive_digest_file").annotations.readOnlyHint, true);
  }
  const a = fixture(Buffer.from("abc"));
  const b = fixture(Buffer.from("abd"));
  assert.notEqual((await a.run("digest_file", { path: a.file.path })).structuredContent?.digest, (await b.run("digest_file", { path: b.file.path })).structuredContent?.digest);
});

test("digest fails closed for folders, missing versions, oversize files, errors and races", async () => {
  const folder = fixture();
  assert.equal((await folder.run("digest_file", { path: "/Private" })).isError, true);
  assert.deepEqual(folder.calls, []);
  for (const kind of ["missing-version", "known-size", "stream-size", "version-race", "path-replacement", "download-error"]) {
    const f = fixture(kind.includes("size") ? Buffer.alloc(100_001) : Buffer.from("abc"));
    if (kind === "missing-version") f.file.etag = "";
    if (kind === "stream-size") f.file.size = 0;
    const download = f.client.download;
    f.client.download = async (...args) => {
      if (kind === "download-error") throw new Error("Download failed.");
      const result = await download(...args);
      if (kind === "version-race") f.change();
      if (kind === "path-replacement") f.file.id = 99;
      return result;
    };
    const result = await f.run("digest_file", { path: f.file.path });
    assert.equal(result.isError, true, kind);
    assert.equal(result.structuredContent, undefined, kind);
    if (kind === "known-size" || kind === "missing-version") assert.deepEqual(f.calls, []);
  }
});

test("MCP transport carries canonical data and a bounded text mirror", async () => {
  const server = new McpServer({ name: "result-regression", version: "1.0.0" });
  const f = fixture(Buffer.from("wire-body".repeat(4000)), server);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const read = await client.callTool({ name: "kdrive_read_file", arguments: { path: f.file.path } }) as Result;
    assert.equal(read.structuredContent?.content, "wire-body".repeat(4000));
    assert.ok(text(read).includes("wire-body".repeat(4000)));
    const listing = await client.callTool({ name: "kdrive_list_directory", arguments: { directoryPath: "/Private" } }) as Result;
    assert.equal(listing.structuredContent?.items.length, 63);
    assert.equal(listing.structuredContent?.folder, "/Private");
    assert.match(text(listing), /from "\/Private"/);
    assert.equal(text(listing).split("\n").filter(l => l.startsWith("- /Private/")).length, 63);
    const root = await client.callTool({ name: "kdrive_list_directory", arguments: {} }) as Result;
    assert.equal(root.structuredContent?.folder, "/");
    assert.match(text(root), /from "\/"/);
    for (const args of [{ path: "/Private" }, { directoryPath: "/Private", path: "/Other" }]) {
      const invalid = await client.callTool({ name: "kdrive_list_directory", arguments: args }) as Result;
      assert.equal(invalid.isError, true);
      assert.match(text(invalid), /directoryPath/);
      assert.equal(invalid.structuredContent, undefined);
    }
    const digest = await client.callTool({ name: "kdrive_digest_file", arguments: { path: f.file.path } }) as Result;
    assert.equal(digest.structuredContent?.algorithm, "sha256");
    assert.ok(!digest.isError);
    assert.ok(text(digest).includes(digest.structuredContent?.digest));
  } finally { await client.close(); await server.close(); }
});

test("trash returns its undo token in text so text-only hosts can restore", async () => {
  const f = fixture();
  (f.client as any).trash = async () => {};
  const prepared = await f.run("prepare_change", { action: "trash", path: f.file.path });
  const token = prepared.structuredContent?.operationToken;
  assert.ok(text(prepared).includes(token));
  const trashed = await f.run("trash", { path: f.file.path, operationToken: token });
  assert.ok(!trashed.isError, text(trashed));
  assert.ok(text(trashed).includes(trashed.structuredContent?.undoToken));
});

test("text mirror is bounded and says where the rest is", async () => {
  const { boundText, TEXT_MIRROR_LIMITS } = await import("../src/text-mirror.js");
  const long = "x".repeat(TEXT_MIRROR_LIMITS.totalChars + 5000);
  const out = boundText(long);
  assert.equal(out.length, TEXT_MIRROR_LIMITS.totalChars);
  assert.match(out, /truncated .* structuredContent/);
  assert.equal(boundText("short"), "short");
});
