import assert from "node:assert/strict";
import test from "node:test";

import { createLabRunnerClient } from "../src/lab-client.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const TICKET_ID = "00000000-0000-4000-8000-000000000001";
const TOPOLOGY = {
  devices: [
    { id: "d1", type: "host", name: "pc1", ports: [{ id: "eth1", vlan: 1 }] },
    {
      id: "d2",
      type: "switch",
      name: "sw1",
      ports: Array.from({ length: 6 }, (_, index) => ({ id: `eth${index + 1}`, vlan: 1 })),
    },
  ],
  links: [{ id: "l1", a: { node: "d1", port: "eth1" }, b: { node: "d2", port: "eth1" } }],
};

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

  await client.create(TICKET_ID, TOPOLOGY);
  await client.destroy(TICKET_ID);
  await client.cleanupStale();

  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ options }) => options.headers.authorization === `Bearer ${TOKEN}`));
  assert.deepEqual(
    JSON.parse(requests[0].options.body),
    { ticketId: TICKET_ID, topology: TOPOLOGY },
  );
  assert.equal(requests[1].options.method, "DELETE");
  assert.equal(requests[2].url, "http://127.0.0.1:8788/internal/cleanup");
});

test("runner client reads console output over the authenticated loopback channel", async () => {
  const requests = [];
  const client = createLabRunnerClient({
    token: TOKEN,
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      return {
        ok: true,
        status: 200,
        json: async () => ({ output: "bridge br0" }),
      };
    },
  });

  const result = await client.console(TICKET_ID, "d3", "mac-table");

  assert.deepEqual(result, { output: "bridge br0" });
  assert.equal(
    requests[0].url,
    `http://127.0.0.1:8788/internal/labs/${TICKET_ID}/console`,
  );
  assert.deepEqual(
    JSON.parse(requests[0].options.body),
    { deviceId: "d3", command: "mac-table" },
  );
});
