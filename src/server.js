import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  QueueFullError,
  QueueTicketNotFoundError,
  SessionQueue,
} from "./session-queue.js";

const HEALTH_PATH = "/api/health";
const QUEUE_PATH = "/api/queue";
const ALLOWED_METHODS = "GET, POST, DELETE, OPTIONS";
const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:5280",
  "https://packetcruisestudio.pages.dev",
];

function parseAllowedOrigins(value) {
  if (value === undefined) return DEFAULT_ALLOWED_ORIGINS;
  return value.split(",").map((origin) => origin.trim()).filter(Boolean);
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

export function createApiServer({
  allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
  queue = new SessionQueue(),
} = {}) {
  const originAllowlist = new Set(allowedOrigins);

  return createServer((req, res) => {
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

    if (pathname === QUEUE_PATH) {
      if (req.method !== "POST") {
        res.setHeader("allow", "POST, OPTIONS");
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      if (hasRequestBody(req)) {
        req.resume();
        sendJson(res, 400, { error: "request_body_not_supported" });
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

    const queueRoute = pathname.match(/^\/api\/queue\/([0-9a-f-]{36})(\/heartbeat)?$/i);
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

    if (!["GET", "POST", "DELETE"].includes(req.method)) {
      res.setHeader("allow", ALLOWED_METHODS);
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });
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
