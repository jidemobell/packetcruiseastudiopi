import { createServer } from "node:http";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { InMemoryRateLimiter } from "./rate-limiter.js";
import {
  QueueFullError,
  QueueTicketNotFoundError,
  SessionQueue,
} from "./session-queue.js";
import {
  createTurnstileVerifier,
  TurnstileUnavailableError,
} from "./turnstile.js";

const HEALTH_PATH = "/api/health";
const QUEUE_PATH = "/api/queue";
const ALLOWED_METHODS = "GET, POST, DELETE, OPTIONS";
const MAX_JOIN_BODY_BYTES = 4096;
const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:5280",
  "https://packetcruisestudio.pages.dev",
];
const DEFAULT_ALLOWED_HOSTNAMES = ["packetcruisestudio.pages.dev"];

function parseAllowedOrigins(value) {
  if (value === undefined) return DEFAULT_ALLOWED_ORIGINS;
  return value.split(",").map((origin) => origin.trim()).filter(Boolean);
}

function parseAllowedHostnames(value) {
  if (value === undefined) return DEFAULT_ALLOWED_HOSTNAMES;
  return value.split(",").map((hostname) => hostname.trim()).filter(Boolean);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

class RequestInputError extends Error {
  constructor(status, code) {
    super(code);
    this.name = "RequestInputError";
    this.status = status;
    this.code = code;
  }
}

export function createApiServer({
  allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
  queue = new SessionQueue(),
  turnstileVerifier = createTurnstileVerifier({
    secret: process.env.TURNSTILE_SECRET_KEY,
    allowedHostnames: parseAllowedHostnames(process.env.TURNSTILE_HOSTNAMES),
  }),
  requestRateLimiter = new InMemoryRateLimiter({
    limit: 60,
    windowMs: 60_000,
  }),
  joinRateLimiter = new InMemoryRateLimiter({
    limit: 5,
    windowMs: 15 * 60_000,
  }),
  trustCloudflareProxy = process.env.TRUST_CLOUDFLARE_PROXY === "true",
} = {}) {
  const originAllowlist = new Set(allowedOrigins);

  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      originAllowlist,
      queue,
      turnstileVerifier,
      requestRateLimiter,
      joinRateLimiter,
      trustCloudflareProxy,
    }).catch((error) => {
      if (error instanceof RequestInputError) {
        sendJson(res, error.status, { error: error.code });
        return;
      }
      if (error instanceof TurnstileUnavailableError) {
        sendJson(res, 503, { error: "turnstile_unavailable" });
        return;
      }

      console.error("[packetcruise-api] request failed", error);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    });
  });
  server.requestTimeout = 15_000;
  return server;
}

async function handleRequest(req, res, {
  originAllowlist,
  queue,
  turnstileVerifier,
  requestRateLimiter,
  joinRateLimiter,
  trustCloudflareProxy,
}) {
  const origin = req.headers.origin;
  res.setHeader("vary", "Origin");

  if (origin && originAllowlist.has(origin)) {
    res.setHeader("access-control-allow-origin", origin);
  }

  if (req.method === "OPTIONS") {
    if (!origin || !originAllowlist.has(origin)) {
      sendJson(res, 403, { error: "origin_not_allowed" });
      return;
    }

    res.setHeader("access-control-allow-methods", ALLOWED_METHODS);
    res.setHeader("access-control-allow-headers", "Content-Type, Authorization");
    res.setHeader("access-control-max-age", "600");
    res.writeHead(204);
    res.end();
    return;
  }

  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  if (pathname === HEALTH_PATH) {
    if (req.method === "GET") {
      sendJson(res, 200, { ok: true, service: "packetcruise-api" });
      return;
    }
    res.setHeader("allow", "GET, OPTIONS");
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }

  const queueRoute = pathname.match(/^\/api\/queue\/([0-9a-f-]{36})(\/heartbeat)?$/i);
  if (pathname !== QUEUE_PATH && !queueRoute) {
    if (!["GET", "POST", "DELETE"].includes(req.method)) {
      res.setHeader("allow", ALLOWED_METHODS);
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
    return;
  }

  const clientIp = getClientIp(req, trustCloudflareProxy);
  if (!clientIp) {
    sendJson(res, 400, { error: "client_ip_unavailable" });
    return;
  }
  if (!applyRateLimit(res, requestRateLimiter, clientIp)) return;

  if (pathname === QUEUE_PATH) {
    if (req.method !== "POST") {
      res.setHeader("allow", "POST, OPTIONS");
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (!applyRateLimit(res, joinRateLimiter, clientIp)) return;

    const turnstileToken = await readTurnstileToken(req);
    const verified = await turnstileVerifier({
      token: turnstileToken,
      remoteIp: clientIp,
    });
    if (!verified) {
      sendJson(res, 403, { error: "turnstile_verification_failed" });
      return;
    }

    try {
      const ticket = queue.join();
      sendJson(res, ticket.state === "reserved" ? 201 : 202, ticket);
    } catch (error) {
      if (error instanceof QueueFullError) {
        sendJson(res, 429, { error: "queue_full" });
        return;
      }
      throw error;
    }
    return;
  }

  if (queueRoute) {
    const [, ticketId, heartbeatPath] = queueRoute;
    const token = getBearerToken(req.headers.authorization);
    if (!token) {
      sendJson(res, 401, { error: "bearer_token_required" });
      return;
    }

    const permittedMethods = heartbeatPath ? "POST, OPTIONS" : "GET, DELETE, OPTIONS";
    if ((heartbeatPath && req.method !== "POST") ||
        (!heartbeatPath && !["GET", "DELETE"].includes(req.method))) {
      res.setHeader("allow", permittedMethods);
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    try {
      if (req.method === "GET" && !heartbeatPath) {
        sendJson(res, 200, queue.getStatus(ticketId, token));
        return;
      }
      if (req.method === "POST" && heartbeatPath) {
        if (hasRequestBody(req)) {
          req.resume();
          sendJson(res, 400, { error: "request_body_not_supported" });
          return;
        }
        sendJson(res, 200, queue.heartbeat(ticketId, token));
        return;
      }
      if (req.method === "DELETE" && !heartbeatPath) {
        sendJson(res, 200, queue.cancel(ticketId, token));
        return;
      }
    } catch (error) {
      if (error instanceof QueueTicketNotFoundError) {
        sendJson(res, 404, { error: "ticket_not_found" });
        return;
      }
      throw error;
    }
  }

  sendJson(res, 404, { error: "not_found" });
}

function getClientIp(req, trustCloudflareProxy) {
  if (trustCloudflareProxy) {
    const forwardedIp = req.headers["cf-connecting-ip"];
    if (typeof forwardedIp !== "string") return null;
    const ip = forwardedIp.trim();
    return isIP(ip) ? ip : null;
  }

  const remoteAddress = req.socket.remoteAddress;
  if (typeof remoteAddress !== "string") return null;
  const ip = remoteAddress.startsWith("::ffff:")
    ? remoteAddress.slice("::ffff:".length)
    : remoteAddress;
  return isIP(ip) ? ip : null;
}

function applyRateLimit(res, limiter, clientIp) {
  const result = limiter.consume(clientIp);
  if (result.allowed) return true;

  res.setHeader("retry-after", String(result.retryAfterSeconds));
  sendJson(res, 429, { error: "rate_limit_exceeded" });
  return false;
}

async function readTurnstileToken(req) {
  const contentType = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    req.resume();
    throw new RequestInputError(415, "application_json_required");
  }

  const contentLength = Number(req.headers["content-length"] || 0);
  if (contentLength > MAX_JOIN_BODY_BYTES) {
    req.resume();
    throw new RequestInputError(413, "request_body_too_large");
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JOIN_BODY_BYTES) {
      req.resume();
      throw new RequestInputError(413, "request_body_too_large");
    }
    chunks.push(chunk);
  }

  if (size === 0) throw new RequestInputError(400, "turnstile_token_required");

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestInputError(400, "invalid_json");
  }

  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      typeof body.turnstileToken !== "string" ||
      body.turnstileToken.length === 0 ||
      body.turnstileToken.length > MAX_JOIN_BODY_BYTES) {
    throw new RequestInputError(400, "invalid_turnstile_token");
  }

  return body.turnstileToken;
}

function getBearerToken(header) {
  if (typeof header !== "string") return null;
  const match = header.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
  return match?.[1] || null;
}

function hasRequestBody(req) {
  const contentLength = Number(req.headers["content-length"] || 0);
  return contentLength > 0 || Boolean(req.headers["transfer-encoding"]);
}

function getPort(value) {
  const port = Number(value ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return port;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const host = process.env.HOST || "127.0.0.1";
  const port = getPort(process.env.PORT);
  const queue = new SessionQueue();
  const server = createApiServer({
    allowedOrigins: parseAllowedOrigins(process.env.ALLOWED_ORIGINS),
    trustCloudflareProxy: process.env.TRUST_CLOUDFLARE_PROXY === "true",
    queue,
  });

  const expiryTimer = setInterval(() => {
    queue.expire();
  }, 30_000);
  expiryTimer.unref();
  server.on("close", () => clearInterval(expiryTimer));

  server.listen(port, host, () => {
    console.log(`Packet Cruise API listening on http://${host}:${port}`);
  });
}
