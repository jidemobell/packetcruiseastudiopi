import assert from "node:assert/strict";
import test from "node:test";

import { createLabRunnerClient } from "../src/lab-client.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const TICKET_ID = "00000000-0000-4000-8000-000000000001";

test("runner client refuses non-loopback runner URLs", () => {
  assert.throws(
    () => createLabRunnerClient({
      baseUrl: "http://0.0.0.0:8788",
      token: TOKEN,
    }),
    /loopback/,
  );
  assert.throws(
    () => createLabRunnerClient({
      baseUrl: "https://127.0.0.1:8788",
      token: TOKEN,
    }),
    /loopback/,
  );
});

test("runner client sends authenticated fixed-profile lifecycle requests", async () => {
  const requests = [];
  const client = createLabRunnerClient({
    token: TOKEN,
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      return { ok: true, status: 200 };
    },
  });

  await client.create(TICKET_ID);
  await client.destroy(TICKET_ID);
  await client.cleanupStale();

  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ options }) => options.headers.authorization === `Bearer ${TOKEN}`));
  assert.deepEqual(JSON.parse(requests[0].options.body), { ticketId: TICKET_ID });
  assert.equal(requests[1].options.method, "DELETE");
  assert.equal(requests[2].url, "http://127.0.0.1:8788/internal/cleanup");
});
