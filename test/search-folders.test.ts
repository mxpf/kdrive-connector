import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { KDriveClient } from "../src/kdrive-client.js";

const items = [
  { id: 1, name: "Archive", type: "dir" },
  { id: 2, name: "Archive.pdf", type: "file", extension_type: "pdf" },
  { id: 3, name: "Archive.png", type: "file", extension_type: "image" },
];

function fixture() {
  const requests: URLSearchParams[] = [];
  const client = new KDriveClient(loadConfig({ INFOMANIAK_DRIVE_ID: "42" }),
    { getAccessToken: async () => "test" }, async (input) => {
      const query = new URL(String(input)).searchParams;
      requests.push(query);
      if (query.getAll("types").includes("dir")) return Response.json({ error: "Validation failed" }, { status: 422 });
      const next = query.has("cursor");
      const data = next ? items : items.slice(1);
      return Response.json({ result: "success", data, has_more: !next, cursor: next ? undefined : "next" });
    });
  return { client, requests };
}

test("folder search preserves the cursor even when the first page only contains files", async () => {
  const { client, requests } = fixture();
  const options = { types: ["dir"], directoryId: 123, queryScope: "filename" as const, limit: 10 };
  const first = await client.search(42, "Archive", options);
  assert.deepEqual(first.data, []);
  assert.equal(first.has_more, true);
  assert.equal(first.cursor, "next");
  const last = await client.search(42, "Archive", { ...options, cursor: first.cursor });
  assert.deepEqual(last.data, [items[0]]);
  assert.equal(last.has_more, false);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.has("types"), false);
    assert.equal(request.get("directory_id"), "123");
    assert.equal(request.get("query_scope"), "filename");
    assert.equal(request.get("limit"), "10");
  }
});

test("mixed searches preserve matching types and file-only searches still use provider filtering", async () => {
  const { client, requests } = fixture();
  const mixed = await client.search(42, "Archive", { types: ["dir", "pdf"], cursor: "next" });
  assert.deepEqual(mixed.data, items.slice(0, 2));
  assert.equal(requests[0].has("types"), false);
  await client.search(42, "Archive", { types: ["image", "pdf"] });
  assert.deepEqual(requests[1].getAll("types"), ["image", "pdf"]);
  assert.deepEqual((await client.search(42, "Archive", { cursor: "next" })).data, items);
});
