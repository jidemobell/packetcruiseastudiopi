import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import test from "node:test";

import { createApiServer } from "../src/server.js";
import { SessionQueue } from "../src/session-queue.js";

const PAGE_ORIGIN = "https://packetcruisestudio.pages.dev";

async function withServer(run, options = {}) {
  const server = createApiServer({ allowedOrigins: [PAGE_ORIGIN], ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

function request(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("health endpoint returns a minimal service status", async () => {
  await withServer(async (baseUrl) => {
    const response = await request(`${baseUrl}/api/health`);

    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { ok: true, service: "packetcruise-api" });
    assert.equal(response.headers["cache-control"], "no-store");
  });
});

test("health endpoint allows the configured Pages origin", async () => {
  await withServer(async (baseUrl) => {
    const response = await request(`${baseUrl}/api/health`, {
      headers: { origin: PAGE_ORIGIN },
    });

    assert.equal(response.headers["access-control-allow-origin"], PAGE_ORIGIN);
  });
});

test("health endpoint does not reflect an unconfigured origin", async () => {
  await withServer(async (baseUrl) => {
    const response = await request(`${baseUrl}/api/health`, {
      headers: { origin: "https://untrusted.example" },
    });

    assert.equal(response.headers["access-control-allow-origin"], undefined);
  });
});

test("preflight permits only configured origins", async () => {
  await withServer(async (baseUrl) => {
    const allowed = await request(`${baseUrl}/api/health`, {
      method: "OPTIONS",
      headers: { origin: PAGE_ORIGIN, "access-control-request-method": "GET" },
    });
    const denied = await request(`${baseUrl}/api/health`, {
      method: "OPTIONS",
      headers: { origin: "https://untrusted.example", "access-control-request-method": "GET" },
    });

    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers["access-control-allow-methods"], "GET, POST, DELETE, OPTIONS");
    assert.equal(denied.status, 403);
  });
});

test("queue tickets use bearer tokens and expose only queue metadata", async () => {
  await withServer(async (baseUrl) => {
    const created = await request(`${baseUrl}/api/queue`, { method: "POST" });
    const ticket = JSON.parse(created.body);
    const unauthorized = await request(`${baseUrl}/api/queue/${ticket.ticketId}`);
    const status = await request(`${baseUrl}/api/queue/${ticket.ticketId}`, {
      headers: { authorization: `Bearer ${ticket.token}` },
    });

    assert.equal(created.status, 201);
    assert.match(ticket.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(unauthorized.status, 401);
    assert.equal(status.status, 200);
    assert.equal(JSON.parse(status.body).token, undefined);
  });
});

test("queue returns 429 when the waiting capacity is reached", async () => {
  const queue = new SessionQueue({ maxWaiting: 1 });
  await withServer(async (baseUrl) => {
    const active = await request(`${baseUrl}/api/queue`, { method: "POST" });
    const waiting = await request(`${baseUrl}/api/queue`, { method: "POST" });
    const full = await request(`${baseUrl}/api/queue`, { method: "POST" });

    assert.equal(active.status, 201);
    assert.equal(waiting.status, 202);
    assert.equal(full.status, 429);
    assert.deepEqual(JSON.parse(full.body), { error: "queue_full" });
  }, { queue });
});

test("unknown routes return 404 and unsupported methods return 405", async () => {
  await withServer(async (baseUrl) => {
    const missing = await request(`${baseUrl}/missing`);
    const unsupported = await request(`${baseUrl}/api/health`, { method: "POST" });

    assert.equal(missing.status, 404);
    assert.equal(unsupported.status, 405);
    assert.equal(unsupported.headers.allow, "GET, OPTIONS");
  });
});
