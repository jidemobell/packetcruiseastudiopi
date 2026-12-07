import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import test from "node:test";

import { createApiServer } from "../src/server.js";
import { InMemoryRateLimiter } from "../src/rate-limiter.js";
import { LabLifecycle } from "../src/lab-lifecycle.js";
import { SessionQueue } from "../src/session-queue.js";
import { createTurnstileVerifier } from "../src/turnstile.js";

const PAGE_ORIGIN = "https://packetcruisestudio.pages.dev";

async function withServer(run, options = {}) {
  const server = createApiServer({
    allowedOrigins: [PAGE_ORIGIN],
    turnstileVerifier: async () => true,
    ...options,
  });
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

function request(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const requestHeaders = { ...headers };
    if (payload !== undefined && !requestHeaders["content-type"]) {
      requestHeaders["content-type"] = "application/json";
    }

    const req = httpRequest(url, { method, headers: requestHeaders }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function joinRequest(url, options = {}) {
  return request(url, {
    method: "POST",
    body: { turnstileToken: "test-turnstile-token" },
    ...options,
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
    const created = await joinRequest(`${baseUrl}/api/queue`);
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

test("active queue tickets provision and tear down their fixed lab", async () => {
  const queue = new SessionQueue();
  const lifecycleEvents = [];
  const labLifecycle = new LabLifecycle({
    queue,
    provisioner: {
      async create(ticketId) { lifecycleEvents.push(["create", ticketId]); },
      async destroy(ticketId) { lifecycleEvents.push(["destroy", ticketId]); },
    },
  });

  await withServer(async (baseUrl) => {
    const created = await joinRequest(`${baseUrl}/api/queue`);
    const ticket = JSON.parse(created.body);
    const cancelled = await request(`${baseUrl}/api/queue/${ticket.ticketId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ticket.token}` },
    });

    assert.equal(created.status, 201);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(lifecycleEvents, [
      ["create", ticket.ticketId],
      ["destroy", ticket.ticketId],
    ]);
  }, { queue, labLifecycle });
});

test("queue reservation fails closed and rolls back when lab provisioning fails", async () => {
  const queue = new SessionQueue();
  const labLifecycle = new LabLifecycle({
    queue,
    provisioner: {
      async create() { throw new Error("runner unavailable"); },
      async destroy() {},
    },
  });

  await withServer(async (baseUrl) => {
    const response = await joinRequest(`${baseUrl}/api/queue`);

    assert.equal(response.status, 503);
    assert.deepEqual(JSON.parse(response.body), { error: "lab_unavailable" });
    assert.equal(queue.activeTicketId, null);
  }, { queue, labLifecycle });
});

test("active expiry tears down the old lab and provisions the promoted ticket", async () => {
  let now = 0;
  const queue = new SessionQueue({
    idleTimeoutMs: 100,
    maxSessionMs: 1000,
    now: () => now,
  });
  const lifecycleEvents = [];
  const labLifecycle = new LabLifecycle({
    queue,
    provisioner: {
      async create(ticketId) { lifecycleEvents.push(["create", ticketId]); },
      async destroy(ticketId) { lifecycleEvents.push(["destroy", ticketId]); },
    },
  });

  await withServer(async (baseUrl) => {
    const activeResponse = await joinRequest(`${baseUrl}/api/queue`);
    const active = JSON.parse(activeResponse.body);
    const waitingResponse = await joinRequest(`${baseUrl}/api/queue`);
    const waiting = JSON.parse(waitingResponse.body);
    now = 100;

    const expiredStatus = await request(`${baseUrl}/api/queue/${active.ticketId}`, {
      headers: { authorization: `Bearer ${active.token}` },
    });
    const promotedStatus = await request(`${baseUrl}/api/queue/${waiting.ticketId}`, {
      headers: { authorization: `Bearer ${waiting.token}` },
    });

    assert.equal(expiredStatus.status, 404);
    assert.equal(JSON.parse(promotedStatus.body).state, "reserved");
    assert.deepEqual(lifecycleEvents, [
      ["create", active.ticketId],
      ["destroy", active.ticketId],
      ["create", waiting.ticketId],
    ]);
  }, { queue, labLifecycle });
});

test("queue returns 429 when the waiting capacity is reached", async () => {
  const queue = new SessionQueue({ maxWaiting: 1 });
  await withServer(async (baseUrl) => {
    const active = await joinRequest(`${baseUrl}/api/queue`);
    const waiting = await joinRequest(`${baseUrl}/api/queue`);
    const full = await joinRequest(`${baseUrl}/api/queue`);

    assert.equal(active.status, 201);
    assert.equal(waiting.status, 202);
    assert.equal(full.status, 429);
    assert.deepEqual(JSON.parse(full.body), { error: "queue_full" });
  }, { queue });
});

test("queue creation fails closed when Turnstile is unavailable", async () => {
  const turnstileVerifier = createTurnstileVerifier({ secret: "" });
  await withServer(async (baseUrl) => {
    const response = await joinRequest(`${baseUrl}/api/queue`);

    assert.equal(response.status, 503);
    assert.deepEqual(JSON.parse(response.body), { error: "turnstile_unavailable" });
  }, { turnstileVerifier });
});

test("queue creation rejects an invalid Turnstile response", async () => {
  await withServer(async (baseUrl) => {
    const response = await joinRequest(`${baseUrl}/api/queue`);

    assert.equal(response.status, 403);
    assert.deepEqual(JSON.parse(response.body), {
      error: "turnstile_verification_failed",
    });
  }, { turnstileVerifier: async () => false });
});

test("queue creation requires a bounded JSON Turnstile token", async () => {
  await withServer(async (baseUrl) => {
    const missing = await request(`${baseUrl}/api/queue`, { method: "POST" });
    const extraFields = await request(`${baseUrl}/api/queue`, {
      method: "POST",
      body: { turnstileToken: "test", topology: {} },
    });

    assert.equal(missing.status, 415);
    assert.deepEqual(JSON.parse(missing.body), {
      error: "application_json_required",
    });
    assert.equal(extraFields.status, 400);
    assert.deepEqual(JSON.parse(extraFields.body), {
      error: "invalid_turnstile_token",
    });
  });
});

test("queue joins are rate-limited per client", async () => {
  const joinRateLimiter = new InMemoryRateLimiter({ limit: 1, windowMs: 60_000 });
  await withServer(async (baseUrl) => {
    const first = await joinRequest(`${baseUrl}/api/queue`);
    const limited = await joinRequest(`${baseUrl}/api/queue`);

    assert.equal(first.status, 201);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers["retry-after"], "60");
    assert.deepEqual(JSON.parse(limited.body), { error: "rate_limit_exceeded" });
  }, { joinRateLimiter });
});

test("Cloudflare client IP is used only when proxy trust is enabled", async () => {
  let observedIp;
  const requestRateLimiter = {
    consume(ip) {
      observedIp = ip;
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
  await withServer(async (baseUrl) => {
    const response = await request(
      `${baseUrl}/api/queue/00000000-0000-4000-8000-000000000000`,
      { headers: { "cf-connecting-ip": "203.0.113.8" } },
    );

    assert.equal(response.status, 401);
    assert.equal(observedIp, "203.0.113.8");
  }, { requestRateLimiter, trustCloudflareProxy: true });

  await withServer(async (baseUrl) => {
    const response = await request(
      `${baseUrl}/api/queue/00000000-0000-4000-8000-000000000000`,
      { headers: { "cf-connecting-ip": "203.0.113.8" } },
    );

    assert.equal(response.status, 401);
  }, {
    requestRateLimiter: {
      consume(ip) {
        observedIp = ip;
        return { allowed: true, retryAfterSeconds: 0 };
      },
    },
  });
  assert.notEqual(observedIp, "203.0.113.8");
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
