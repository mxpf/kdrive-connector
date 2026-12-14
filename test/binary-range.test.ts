import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createBinaryExport, serveBinaryExport } from "../src/binary-export.js";
import { KDriveClient } from "../src/kdrive-client.js";
import { fetchBinarySource } from "../src/binary-transport.js";
import type { AppConfig } from "../src/config.js";

const secret = "synthetic-range-test-only-signing-secret";
const bytes = new TextEncoder().encode("0123456789abcdef");
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const config = { apiBaseUrl: "https://api.infomaniak.com" } as AppConfig;
const signal = () => AbortSignal.timeout(5000);
const envelope = (data: unknown) => Response.json({ result: "success", data });

async function fixture(data = bytes) {
  const ref = await createBinaryExport(secret, "https://range.example", "owner", 42,
    { id: 7, name: "recording.m4a", type: "file", mime_type: "audio/mp4" }, "pinned",
    { size_bytes: data.length, sha256: sha256(data) });
  return { ...ref, token: new URL(ref.download_url).pathname.slice(8) };
}

test("single ranges return exact bytes for both native 206 and full-file fallback", async () => {
  const ref = await fixture();
  for (const native of [false, true]) {
    for (const [range, start, end] of [
      ["bytes=0-0", 0, 0], ["bytes=2-5", 2, 5], ["bytes=12-", 12, 15],
      ["bytes=-4", 12, 15], ["bytes=14-100", 14, 15], ["bytes=-100", 0, 15],
    ] as const) {
      const response = await serveBinaryExport(new Request(ref.download_url, { headers: { range } }), ref.token, {
        secret, subject: "owner", driveId: 42,
        client: { downloadVersionStream: async (_drive, _file, _version, _signal, requested) => {
          assert.deepEqual(requested, { start, end });
          return native
            ? new Response(bytes.slice(start, end + 1), { status: 206, headers: {
              "content-range": `bytes ${start}-${end}/${bytes.length}`, "content-length": String(end - start + 1),
            } }) : new Response(new ReadableStream({ start(controller) {
              for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
              controller.close();
            } }));
        } },
      });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${bytes.length}`);
      assert.equal(response.headers.get("content-length"), String(end - start + 1));
      assert.equal(response.headers.get("accept-ranges"), "bytes");
      assert.equal(response.headers.get("content-type"), "audio/mp4");
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(start, end + 1));
    }
  }
});

test("invalid ranges return 416 without fetching, HEAD ignores Range, If-Range chooses full or partial", async () => {
  const ref = await fixture();
  let calls = 0;
  const client = { downloadVersionStream: async () => { calls++; return new Response(bytes); } };
  const options = { secret, subject: "owner", driveId: 42, client };
  for (const range of ["bytes=", "bytes=-0", "bytes=16-", "bytes=9-2", "bytes=0-1,4-5", "words=0-1", "bytes=9007199254740992-"]) {
    const r = await serveBinaryExport(new Request(ref.download_url, { headers: { range } }), ref.token, options);
    assert.equal(r.status, 416);
    assert.equal(r.headers.get("content-range"), "bytes */16");
    assert.equal(r.headers.get("content-length"), "0");
    assert.equal(await r.text(), "");
  }
  const head = await serveBinaryExport(new Request(ref.download_url, { method: "HEAD", headers: { range: "bytes=0-1" } }), ref.token, options);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "16");
  assert.equal(head.headers.get("content-range"), null);
  assert.equal(await head.text(), "");
  assert.equal(calls, 0);
  for (const [validator, status] of [[`"sha256-${ref.sha256}"`, 206], ["stale", 200]] as const) {
    const r = await serveBinaryExport(new Request(ref.download_url, { headers: { range: "bytes=0-1", "if-range": validator } }), ref.token, options);
    assert.equal(r.status, status);
    assert.deepEqual(new Uint8Array(await r.arrayBuffer()), status === 206 ? bytes.slice(0, 2) : bytes);
  }
  const empty = await fixture(new Uint8Array());
  const zero = await serveBinaryExport(new Request(empty.download_url, { headers: { range: "bytes=0-" } }), empty.token, options);
  assert.equal(zero.status, 416);
});

test("authorization and expiry are checked before ranges, HEAD errors have no body", async () => {
  const ref = await fixture();
  const client = { downloadVersionStream: async () => { throw Error("Must not fetch"); } };
  for (const options of [{ subject: "other", driveId: 42 }, { subject: "owner", driveId: 43 }, { subject: "owner", driveId: 42, maxBytes: 1 }]) {
    const r = await serveBinaryExport(new Request(ref.download_url, { headers: { range: "bytes=0-1" } }), ref.token,
      { ...options, secret, client });
    assert.equal(r.status, 410);
  }
  const expired = await createBinaryExport(secret, "https://range.example", "owner", 42,
    { id: 7, name: "recording.m4a", type: "file" }, "pinned", { size_bytes: bytes.length, sha256: sha256(bytes) }, 0);
  const r = await serveBinaryExport(new Request(expired.download_url, { method: "HEAD" }), new URL(expired.download_url).pathname.slice(8),
    { secret, subject: "owner", driveId: 42, client });
  assert.equal(r.status, 410);
  assert.equal(await r.text(), "");
});

test("wrong native range/length/encoding fails closed and truncated bodies never complete", async () => {
  const ref = await fixture();
  for (const headers of [
    { "content-range": "bytes 1-2/16" },
    { "content-range": "bytes 0-1/17" },
    { "content-range": "bytes 0-1/16", "content-length": "3" },
    { "content-range": "bytes 0-1/16", "content-encoding": "gzip" },
  ]) {
    const r = await serveBinaryExport(new Request(ref.download_url, { headers: { range: "bytes=0-1" } }), ref.token, {
      secret, subject: "owner", driveId: 42,
      client: { downloadVersionStream: async () => new Response(bytes.slice(0, 2), { status: 206, headers }) },
    });
    assert.equal(r.status, 502);
    assert.equal(r.headers.get("content-range"), null);
  }
  for (const size of [1, 3]) {
    const r = await serveBinaryExport(new Request(ref.download_url, { headers: { range: "bytes=0-1" } }), ref.token, {
      secret, subject: "owner", driveId: 42,
      client: { downloadVersionStream: async () => new Response(new Uint8Array(size), { status: 206, headers: { "content-range": "bytes 0-1/16" } }) },
    });
    await assert.rejects(() => r.arrayBuffer(), /integrity/);
  }
});

test("full-source fallback verifies even corruption outside the selected range", async () => {
  const ref = await fixture();
  const corrupt = bytes.slice(); corrupt[15] = 0;
  const r = await serveBinaryExport(new Request(ref.download_url, { headers: { range: "bytes=0-1" } }), ref.token, {
    secret, subject: "owner", driveId: 42,
    client: { downloadVersionStream: async () => new Response(corrupt) },
  });
  await assert.rejects(() => r.arrayBuffer(), /integrity/);
});

test("range goes to approved CDN without API credentials and checks pinned metadata at EOF", async () => {
  for (const drift of [false, true]) {
    let metadata = 0;
    const fake: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/download")) {
        assert.equal(new Headers(init?.headers).get("range"), "bytes=2-5");
        return new Response(null, { status: 302, headers: { location: "https://download.kdrive.infomaniakusercontent.com/signed" } });
      }
      if (url.hostname === "download.kdrive.infomaniakusercontent.com") {
        assert.equal(new Headers(init?.headers).get("authorization"), null);
        assert.equal(new Headers(init?.headers).get("range"), "bytes=2-5");
        return new Response(bytes.slice(2, 6), { status: 206, headers: { "content-range": "bytes 2-5/16" } });
      }
      metadata++;
      return envelope({ id: 7, type: "file", size: 16, etag: drift && metadata > 1 ? "changed" : "pinned" });
    };
    const client = new KDriveClient(config, { getAccessToken: async () => "synthetic" }, fake);
    const r = await client.downloadVersionStream(42, 7, "pinned", signal(), { start: 2, end: 5 });
    assert.equal(r.status, 206);
    if (drift) await assert.rejects(() => r.arrayBuffer(), /changed/);
    else assert.deepEqual(new Uint8Array(await r.arrayBuffer()), bytes.slice(2, 6));
    assert.equal(metadata, 2);
  }
});

test("ordinary source uploads still reject 206 and range redirects retain host controls", async () => {
  const dns = async () => undefined;
  await assert.rejects(() => fetchBinarySource("https://files.oaiusercontent.com/test", ["files.oaiusercontent.com"], signal(),
    async () => new Response(bytes, { status: 206 }), dns), /complete HTTP 200/);
  await assert.rejects(() => fetchBinarySource("https://files.oaiusercontent.com/test", ["files.oaiusercontent.com"], signal(),
    async () => new Response(null, { status: 302, headers: { location: "https://evil.example/test" } }), dns, { start: 0, end: 1 }), /allowlist/);
});

test("native ranges stream bounded chunks and cancellation reaches upstream", async () => {
  const total = 100 * 1024 * 1024;
  const ref = await createBinaryExport(secret, "https://range.example", "owner", 42,
    { id: 7, name: "large.m4a", type: "file" }, "pinned", { size_bytes: total, sha256: "0".repeat(64) });
  let produced = 0;
  let cancelled = false;
  const length = 8 * 1024 * 1024;
  const r = await serveBinaryExport(new Request(ref.download_url, { headers: { range: `bytes=0-${length - 1}` } }), new URL(ref.download_url).pathname.slice(8), {
    secret, subject: "owner", driveId: 42,
    client: { downloadVersionStream: async () => new Response(new ReadableStream({
      pull(controller) { produced += 65536; controller.enqueue(new Uint8Array(65536)); },
      cancel() { cancelled = true; },
    }), { status: 206, headers: { "content-range": `bytes 0-${length - 1}/${total}` } }) },
  });
  const reader = r.body!.getReader();
  assert.equal((await reader.read()).value!.length, 65536);
  await reader.cancel();
  assert.ok(cancelled);
  assert.ok(produced <= 4 * 65536, `Unexpected read-ahead: ${produced}`);
});
