import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import {
  createLabManager,
  createLabRunnerServer,
} from "../src/lab-runner.js";

const TICKET_ID = "00000000-0000-4000-8000-000000000001";
const TOKEN = "0123456789abcdef0123456789abcdef";

test("lab creation uses only fixed containers on an internal bridge", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  await manager.create(TICKET_ID);

  const network = calls.find((args) => args[0] === "network" && args[1] === "create");
  const containers = calls.filter((args) => args[0] === "run");
  assert.ok(network.includes("--internal"));
  assert.equal(containers.length, 2);
  for (const args of containers) {
    assert.ok(args.includes("--cpus"));
    assert.ok(args.includes("--memory"));
    assert.ok(args.includes("--pids-limit"));
    assert.ok(args.includes("--cap-drop"));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--security-opt"));
    assert.ok(args.some((arg) => arg.includes(TICKET_ID)));
    assert.ok(!args.includes("--publish"));
    assert.ok(!args.includes("--privileged"));
  }
});

test("lab creation removes partial resources if a container fails to start", async () => {
  let runCount = 0;
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      if (args[0] === "run" && ++runCount === 2) {
        throw new Error("container failed");
      }
      return "";
    },
  });

  await assert.rejects(manager.create(TICKET_ID), /container failed/);
  assert.ok(calls.some((args) => args[0] === "ps"));
  assert.ok(calls.some((args) => args[0] === "network" && args[1] === "ls"));
});

test("runner rejects unauthenticated and malformed requests", async () => {
  const calls = [];
  const manager = {
    async create(ticketId) { calls.push(["create", ticketId]); },
    async destroy(ticketId) { calls.push(["destroy", ticketId]); },
    async cleanupStale() { calls.push(["cleanup"]); },
  };
  const server = createLabRunnerServer({ token: TOKEN, manager });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const unauthorized = await fetch(`${baseUrl}/internal/cleanup`, { method: "POST" });
    const malformed = await fetch(`${baseUrl}/internal/labs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ticketId: TICKET_ID, image: "untrusted/image" }),
    });

    assert.equal(unauthorized.status, 401);
    assert.equal(malformed.status, 400);
    assert.deepEqual(calls, []);
  } finally {
    server.close();
  }
});

test("runner accepts only a fixed-profile create and scoped teardown", async () => {
  const calls = [];
  const manager = {
    async create(ticketId) { calls.push(["create", ticketId]); },
    async destroy(ticketId) { calls.push(["destroy", ticketId]); },
    async cleanupStale() { calls.push(["cleanup"]); },
  };
  const server = createLabRunnerServer({ token: TOKEN, manager });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json",
  };

  try {
    const created = await fetch(`${baseUrl}/internal/labs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ticketId: TICKET_ID }),
    });
    const removed = await fetch(`${baseUrl}/internal/labs/${TICKET_ID}`, {
      method: "DELETE",
      headers,
    });

    assert.equal(created.status, 201);
    assert.equal(removed.status, 200);
    assert.deepEqual(calls, [["create", TICKET_ID], ["destroy", TICKET_ID]]);
  } finally {
    server.close();
  }
});
