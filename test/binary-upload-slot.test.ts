import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerBinaryTools } from "../src/binary-tools.js";
import { createBinaryUploadSlot, serveBinaryUploadSlot } from "../src/binary-upload-slot.js";
import { BINARY_CHUNK_BYTES } from "../src/binary-transport.js";
import { loadConfig } from "../src/config.js";
import { KDriveClient } from "../src/kdrive-client.js";
import { MemoryOperationNonceStore, UPLOAD_SLOT_TTL_MS, generateOperationSecret, signKDrivePayload } from "../src/operation-token.js";

const config = loadConfig({ INFOMANIAK_API_BASE_URL: "https://api.infomaniak.com", INFOMANIAK_DRIVE_ID: "42" });
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const envelope = (data: unknown) => Response.json({ result: "success", data });
const ORIGIN = "https://connector.example";
const target = { directoryId: 7, path: "/Private/Fonts/Gordon.otf", fileName: "Gordon.otf" };

function provider(options: { conflict?: boolean } = {}) {
  const chunks: Uint8Array[] = [];
  let started = 0, finalized = 0, canceled = 0, declared = 0;
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/start")) {
      started++;
      if (options.conflict) return Response.json({ result: "error", error: { code: "conflict_error", description: "private provider text" } }, { status: 409 });
      const body = JSON.parse(String(init?.body));
      assert.equal(body.conflict, "error");
      assert.equal(body.directory_id, 7);
      assert.equal(body.file_name, "Gordon.otf");
      declared = body.total_size;
      assert.equal(body.total_chunks, Math.ceil(declared / BINARY_CHUNK_BYTES));
      return envelope({ token: "slot-session", upload_url: "https://1-14-v3-12.upload.kdrive.infomaniak.com/" });
    }
    if (url.pathname.endsWith("/chunk")) { chunks.push(new Uint8Array(init!.body as Uint8Array)); return envelope({ status: "ok" }); }
    if (init?.method === "DELETE") { canceled++; return envelope(true); }
    if (url.pathname.endsWith("/finish")) {
      finalized++;
      return envelope({ result: true, file: { id: 99, name: "Gordon.otf", type: "file", etag: "v1", size: declared, path: "/Private/Fonts/Gordon.otf", mime_type: "font/otf" } });
    }
    throw new Error("Unexpected provider request");
  };
  return { client: new KDriveClient(config, { getAccessToken: async () => "private-api-token" }, fakeFetch), chunks,
    started: () => started, finalized: () => finalized, canceled: () => canceled };
}

async function slotFor(bytes: Uint8Array, nonces = new MemoryOperationNonceStore(), secret = generateOperationSecret(), now = Date.now()) {
  const slot = await createBinaryUploadSlot(secret, ORIGIN, "Owner", 42, target, { size_bytes: bytes.length, sha256: sha(bytes) }, nonces, now);
  return { slot, nonces, secret, token: slot.upload_url.split("/upload/")[1] };
}
const put = (url: string, bytes: Uint8Array, headers: Record<string, string> = {}) =>
  new Request(url, { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length), ...headers } });
const serve = (request: Request, token: string, h: ReturnType<typeof provider>, s: { secret: string; nonces: MemoryOperationNonceStore }, extra: Partial<Parameters<typeof serveBinaryUploadSlot>[2]> = {}) =>
  serveBinaryUploadSlot(request, token, { secret: s.secret, subject: "owner", driveId: 42, client: h.client, nonceStore: s.nonces, buildOpenUrl: () => `${ORIGIN}/open/x`, ...extra });

test("a reserved slot takes one PUT and saves exactly the promised bytes", async () => {
  const bytes = new Uint8Array(BINARY_CHUNK_BYTES + 1234).map((_, i) => (i * 31) & 255);
  const h = provider();
  const s = await slotFor(bytes);
  assert.equal(s.slot.method, "PUT");
  assert.equal(s.slot.single_use, true);
  assert.ok(s.slot.upload_url.startsWith(`${ORIGIN}/upload/`));
  assert.ok(Date.parse(s.slot.expires_at) - Date.now() <= UPLOAD_SLOT_TTL_MS);
  const response = await serve(put(s.slot.upload_url, bytes), s.token, h, s);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual({ status: body.status, path: body.path, size: body.size_bytes, sha256: body.sha256, version: body.resolved_version, openUrl: body.openUrl },
    { status: "uploaded", path: "/Private/Fonts/Gordon.otf", size: bytes.length, sha256: sha(bytes), version: "v1", openUrl: `${ORIGIN}/open/x` });
  assert.match(String(body.trace_id), /^[0-9a-f-]{36}$/);
  assert.equal(h.chunks.length, 2);
  assert.equal(sha(Buffer.concat(h.chunks)), sha(bytes));
  assert.equal(h.finalized(), 1);
  assert.ok(!JSON.stringify(body).includes("private-api-token"));
});

test("a slot starts at most one upload", async () => {
  const bytes = new TextEncoder().encode("once only");
  const h = provider();
  const s = await slotFor(bytes);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, s)).status, 201);
  const again = await serve(put(s.slot.upload_url, bytes), s.token, h, s);
  assert.equal(again.status, 409);
  assert.equal(again.headers.get("x-kdrive-error-code"), "REFERENCE_INVALID_OR_EXPIRED");
  assert.equal(h.started(), 1);
  assert.equal(h.finalized(), 1);
});

test("mistakes in the request are refused without spending the slot or touching the provider", async () => {
  const bytes = new TextEncoder().encode("the exact file");
  const h = provider();
  const s = await slotFor(bytes);
  const get = await serve(new Request(s.slot.upload_url), s.token, h, s);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "PUT");
  const post = await serve(new Request(s.slot.upload_url, { method: "POST", body: bytes }), s.token, h, s);
  assert.equal(post.status, 405);
  const short = await serve(put(s.slot.upload_url, bytes.slice(1)), s.token, h, s);
  assert.equal(short.status, 400);
  assert.equal((await short.json() as { binary_error_code: string }).binary_error_code, "INTEGRITY_MISMATCH");
  const encoded = await serve(put(s.slot.upload_url, bytes, { "content-encoding": "gzip" }), s.token, h, s);
  assert.equal(encoded.status, 400);
  const empty = await serve(new Request(s.slot.upload_url, { method: "PUT" }), s.token, h, s);
  assert.equal(empty.status, 400);
  assert.equal(h.started(), 0);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, s)).status, 201);
});

test("bytes that differ from the promised digest are never finalized", async () => {
  const bytes = new TextEncoder().encode("approved contents");
  const other = new TextEncoder().encode("swapped  contents");
  assert.equal(other.length, bytes.length);
  const h = provider();
  const s = await slotFor(bytes);
  const response = await serve(put(s.slot.upload_url, other), s.token, h, s);
  assert.equal(response.status, 422);
  assert.equal((await response.json() as { binary_error_code: string }).binary_error_code, "INTEGRITY_MISMATCH");
  assert.equal(h.finalized(), 0);
  assert.equal(h.canceled(), 1);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, s)).status, 409, "the slot is spent");
});

test("a body longer or shorter than promised is not finalized even without Content-Length", async () => {
  const bytes = new TextEncoder().encode("twelve bytes");
  for (const sent of [new TextEncoder().encode("twelve bytes and more"), new TextEncoder().encode("twelve")]) {
    const h = provider();
    const s = await slotFor(bytes);
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(sent); c.close(); } });
    const request = new Request(s.slot.upload_url, { method: "PUT", body: stream, duplex: "half" } as RequestInit);
    const response = await serve(request, s.token, h, s);
    assert.ok(response.status >= 400);
    assert.equal(h.finalized(), 0);
  }
});

test("expired, foreign, forged and wrong-type tokens are refused before anything else", async () => {
  const bytes = new TextEncoder().encode("file");
  const h = provider();
  const old = await slotFor(bytes, new MemoryOperationNonceStore(), generateOperationSecret(), Date.now() - UPLOAD_SLOT_TTL_MS - 1000);
  assert.equal((await serve(put(old.slot.upload_url, bytes), old.token, h, old)).status, 410);
  const s = await slotFor(bytes);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, s, { subject: "someone-else" })).status, 410);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, s, { driveId: 43 })).status, 410);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, s, { maxBytes: 2 })).status, 410);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, { ...s, secret: generateOperationSecret() })).status, 410);
  const [payload, signature] = s.token.split(".");
  const forged = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), fileName: "evil.exe" })).toString("base64url")}.${signature}`;
  assert.equal((await serve(put(s.slot.upload_url, bytes), forged, h, s)).status, 410);
  const open = await signKDrivePayload(s.secret, { v: 1, type: "open", driveId: 42, fileId: 9, path: "/x", issuedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  assert.equal((await serve(put(s.slot.upload_url, bytes), open, h, s)).status, 410);
  const long = await signKDrivePayload(s.secret, { v: 1, type: "upload", jti: "j", driveId: 42, directoryId: 7, path: "/x", subject: "owner", fileName: "x", size: 4, sha256: sha(bytes), issuedAt: Date.now(), expiresAt: Date.now() + UPLOAD_SLOT_TTL_MS + 60_000 });
  assert.equal((await serve(put(s.slot.upload_url, bytes), long, h, s)).status, 410, "a slot cannot outlive ten minutes");
  assert.equal(h.started(), 0);
  assert.equal((await serve(put(s.slot.upload_url, bytes), s.token, h, s)).status, 201, "refusals did not spend the real slot");
});

test("an existing destination is a conflict, and provider text does not escape", async () => {
  const bytes = new TextEncoder().encode("file");
  const h = provider({ conflict: true });
  const s = await slotFor(bytes);
  const response = await serve(put(s.slot.upload_url, bytes), s.token, h, s);
  const text = await response.text();
  assert.equal(response.status, 409);
  assert.equal(response.headers.get("x-kdrive-error-code"), "DESTINATION_CONFLICT");
  assert.ok(!text.includes("private provider text") && !text.includes("private-api-token"));
});

test("slots are HTTPS only", async () => {
  await assert.rejects(() => createBinaryUploadSlot(generateOperationSecret(), "http://connector.example", "owner", 42, target, { size_bytes: 1, sha256: "a".repeat(64) }, new MemoryOperationNonceStore()));
});

test("kdrive_create_upload validates the destination and returns a usable slot; stdio reports no endpoint", async () => {
  const bytes = new TextEncoder().encode("through the tool");
  const h = provider();
  const secret = generateOperationSecret();
  const nonces = new MemoryOperationNonceStore();
  const resolved: string[] = [];
  h.client.resolvePath = async (_drive, path) => { resolved.push(path); return path === "/Private/Fonts" ? { id: 7, name: "Fonts", type: "dir" } : { id: 8, name: "note.txt", type: "file" }; };
  const connect = async (remote: boolean) => {
    const server = new McpServer({ name: "slot-test", version: "1" });
    registerBinaryTools(server, h.client, { driveId: 42, buildOpenUrl: () => `${ORIGIN}/open/x`,
      ...(remote ? { buildBinaryUpload: (t, e) => createBinaryUploadSlot(secret, ORIGIN, "owner", 42, t, e, nonces) } : {}) });
    const client = new Client({ name: "slot-client", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st); await client.connect(ct);
    return { client, close: async () => { await client.close(); await server.close(); } };
  };
  const remote = await connect(true);
  try {
    const tool = (await remote.client.listTools()).tools.find(t => t.name === "kdrive_create_upload")!;
    assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), ["path", "sha256", "size"]);
    assert.equal(tool.annotations?.readOnlyHint, false);
    const made = await remote.client.callTool({ name: tool.name, arguments: { path: "/Private/Fonts/Gordon.otf", size: bytes.length, sha256: sha(bytes).toUpperCase() } });
    assert.notEqual(made.isError, true);
    const slot = made.structuredContent as { status: string; upload_url: string; path: string; sha256: string; size_bytes: number };
    assert.deepEqual({ status: slot.status, path: slot.path, sha256: slot.sha256, size: slot.size_bytes },
      { status: "upload_slot_ready", path: "/Private/Fonts/Gordon.otf", sha256: sha(bytes), size: bytes.length });
    assert.deepEqual(resolved, ["/Private/Fonts"]);
    assert.equal(h.started(), 0, "reserving writes nothing");
    const response = await serve(put(slot.upload_url, bytes), slot.upload_url.split("/upload/")[1], h, { secret, nonces });
    assert.equal(response.status, 201);
    const notFolder = await remote.client.callTool({ name: tool.name, arguments: { path: "/Private/note.txt/Gordon.otf", size: 1, sha256: "a".repeat(64) } });
    assert.equal(notFolder.isError, true);
    for (const bad of [{ path: "/Private/Fonts/Gordon.otf", size: 0, sha256: "a".repeat(64) }, { path: "/Private/Fonts/Gordon.otf", size: 1, sha256: "abc" }, { path: "/Private/Fonts/Gordon.otf", size: 200 * 1024 * 1024, sha256: "a".repeat(64) }]) {
      assert.equal((await remote.client.callTool({ name: tool.name, arguments: bad })).isError, true);
    }
  } finally { await remote.close(); }
  const stdio = await connect(false);
  try {
    const result = await stdio.client.callTool({ name: "kdrive_create_upload", arguments: { path: "/Private/Fonts/Gordon.otf", size: 1, sha256: "a".repeat(64) } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.structuredContent), /HTTPS remote connector/);
  } finally { await stdio.close(); }
});
