import { expect, it, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import { createHash } from "node:crypto";
import { createBinaryExport, serveBinaryExport } from "../../src/binary-export";

const secret = "test-only-operation-secret-for-discovery";

it("binary route serves GET and HEAD without OAuth and rejects unsupported methods", async () => {
  const bytes = new TextEncoder().encode("synthetic complete bytes");
  const ref = await createBinaryExport(secret, "https://local.test", env.ALLOWED_GITHUB_LOGIN, 42,
    { id: 7, name: "synthetic.pdf", type: "file", mime_type: "application/pdf" }, 8,
    { size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    expect(String(input)).toBe("https://api.infomaniak.com/2/drive/42/files/7/versions/8/download");
    return new Response(bytes);
  });
  try {
    const response = await SELF.fetch(ref.download_url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    const head = await SELF.fetch(ref.download_url, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    const post = await SELF.fetch(ref.download_url, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally { upstream.mockRestore(); }
});

it.each([0, 1, 131072])("fixed-length stream preserves integrity and zero-byte handling: %i bytes", async size => {
  const bytes = new Uint8Array(size).fill(7);
  const ref = await createBinaryExport(secret, "https://local.test", "owner", 42,
    { id: 7, name: "synthetic.bin", type: "file" }, 8,
    { size_bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  for (const corrupt of [false, true]) {
    const response = await serveBinaryExport(new Request(ref.download_url), new URL(ref.download_url).pathname.slice(8), {
      secret: secret, subject: "owner", driveId: 42,
      client: { downloadVersionStream: async () => new Response(corrupt ? new Uint8Array(size || 1) : bytes) },
    });
    if (corrupt && size === 0) expect(response.status).toBe(502);
    else if (corrupt) await expect(response.arrayBuffer()).rejects.toThrow();
    else expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  }
});

it("upload route takes one PUT without OAuth, through the real nonce store, and is single-use", async () => {
  const { createBinaryUploadSlot } = await import("../../src/binary-upload-slot");
  const bytes = new TextEncoder().encode("synthetic bytes from a shell");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const nonces = env.KDRIVE_OPERATION_NONCES.getByName(`${env.ALLOWED_GITHUB_LOGIN.toLowerCase()}:42`);
  const slot = await createBinaryUploadSlot(secret, "https://local.test", env.ALLOWED_GITHUB_LOGIN, 42,
    { directoryId: 7, path: "/Private/synthetic.bin", fileName: "synthetic.bin" }, { size_bytes: bytes.length, sha256 },
    { issue: (jti, expiresAt) => nonces.issue(jti, expiresAt) });
  const sent: Uint8Array[] = [];
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer /);
    if (url.pathname === "/3/drive/42/upload/session/start") {
      expect(JSON.parse(String(init?.body))).toMatchObject({ directory_id: 7, file_name: "synthetic.bin", conflict: "error", total_size: bytes.length });
      return Response.json({ result: "success", data: { token: "route-session", upload_url: "https://api.infomaniak.com/" } });
    }
    if (url.pathname === "/3/drive/42/upload/session/route-session/chunk") { sent.push(new Uint8Array(init!.body as Uint8Array)); return Response.json({ result: "success", data: { status: "ok" } }); }
    if (url.pathname === "/3/drive/42/upload/session/route-session/finish") {
      return Response.json({ result: "success", data: { result: true, file: { id: 99, name: "synthetic.bin", type: "file", etag: "v1", size: bytes.length, path: "/Private/synthetic.bin" } } });
    }
    throw new Error(`unexpected provider request ${url.pathname}`);
  });
  try {
    const wrong = await SELF.fetch(slot.upload_url);
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("PUT");
    const response = await SELF.fetch(slot.upload_url, { method: "PUT", body: bytes, headers: { "content-type": "application/octet-stream" } });
    expect(response.status).toBe(201);
    expect(response.headers.get("www-authenticate")).toBeNull();
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: "uploaded", path: "/Private/synthetic.bin", size_bytes: bytes.length, sha256, resolved_version: "v1" });
    expect(String(body.openUrl)).toMatch(/\/open\//);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual(bytes);
    const again = await SELF.fetch(slot.upload_url, { method: "PUT", body: bytes });
    expect(again.status).toBe(409);
    expect(upstream).toHaveBeenCalledTimes(3);
    const garbage = await SELF.fetch("https://local.test/upload/not-a-token", { method: "PUT", body: bytes });
    expect(garbage.status).toBe(410);
  } finally { upstream.mockRestore(); }
});
