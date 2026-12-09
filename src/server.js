import { createServer } from "node:http";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createLabRunnerClient } from "./lab-client.js";
import { CONSOLE_COMMAND_NAMES, isConsoleCommandFor } from "./console-commands.js";
import { LabLifecycle } from "./lab-lifecycle.js";
import { TopologyValidationError, validateLiveTopology } from "./live-topology.js";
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
const MAX_JOIN_BODY_BYTES = 16_384;
const MAX_CONSOLE_BODY_BYTES = 1024;
const CONSOLE_COMMANDS = new Set(CONSOLE_COMMAND_NAMES);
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

class LabUnavailableError extends Error {
  constructor(cause) {
    super("The lab runner is unavailable", { cause });
    this.name = "LabUnavailableError";
  }
}

export function createApiServer({
  allowedOrigins = DEFAULT_ALLOWED_ORIGINS,
  queue = new SessionQueue(),
  labLifecycle = null,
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
      labLifecycle,
      turnstileVerifier,
      requestRateLimiter,
      joinRateLimiter,
      trustCloudflareProxy,
    }).catch((error) => {
      if (error instanceof RequestInputError) {
        sendJson(res, error.status, { error: error.code });
        return;
      }
      if (error instanceof TopologyValidationError) {
        sendJson(res, 400, { error: error.code });
        return;
      }
      if (error instanceof TurnstileUnavailableError) {
        sendJson(res, 503, { error: "turnstile_unavailable" });
        return;
      }
      if (error instanceof LabUnavailableError) {
        sendJson(res, 503, { error: "lab_unavailable" });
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
  labLifecycle,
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

  const queueRoute = pathname.match(/^\/api\/queue\/([0-9a-f-]{36})(?:\/(heartbeat|console))?$/i);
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

    const { turnstileToken, topology } = await readJoinRequest(req);
    const verified = await turnstileVerifier({
      token: turnstileToken,
      remoteIp: clientIp,
    });
    if (!verified) {
      sendJson(res, 403, { error: "turnstile_verification_failed" });
      return;
    }
    if (!labLifecycle) throw new LabUnavailableError(new Error("Live lab runner is disabled"));

    try {
      const ticket = queue.join({ topology });
      try {
        await reconcileLab(labLifecycle);
      } catch (error) {
        try {
          queue.cancel(ticket.ticketId, ticket.token);
          await reconcileLab(labLifecycle);
        } catch (cleanupError) {
          console.error("[packetcruise-api] failed to roll back lab reservation", cleanupError);
        }
        throw error;
      }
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
    const [, ticketId, action] = queueRoute;
    const token = getBearerToken(req.headers.authorization);
    if (!token) {
      sendJson(res, 401, { error: "bearer_token_required" });
      return;
    }

    if (action === "console") {
      if (req.method !== "POST") {
        res.setHeader("allow", "POST, OPTIONS");
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }

      const { deviceId, command } = await readConsoleRequest(req);
      try {
        const status = queue.getStatus(ticketId, token);
        const topology = queue.getTopology(ticketId, token);
        if (status.state !== "reserved" || queue.activeTicketId !== ticketId) {
          sendJson(res, 409, { error: "ticket_not_active" });
          return;
        }
        const device = topology?.devices.find((candidate) => candidate.id === deviceId);
        if (!device || device.type === "host") {
          sendJson(res, 404, { error: "device_not_found" });
          return;
        }
        if (!isConsoleCommandFor(device.type, command)) {
          sendJson(res, 400, { error: "invalid_console_request" });
          return;
        }
        if (!labLifecycle) throw new Error("Live lab runner is disabled");
        const result = await labLifecycle.console(ticketId, deviceId, command);
        sendJson(res, 200, result);
      } catch (error) {
        if (error instanceof QueueTicketNotFoundError) {
          sendJson(res, 404, { error: "ticket_not_found" });
          return;
        }
        throw new LabUnavailableError(error);
      }
      return;
    }

    const heartbeatPath = action === "heartbeat";
    const permittedMethods = heartbeatPath ? "POST, OPTIONS" : "GET, DELETE, OPTIONS";
    if ((heartbeatPath && req.method !== "POST") ||
        (!heartbeatPath && !["GET", "DELETE"].includes(req.method))) {
      res.setHeader("allow", permittedMethods);
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    try {
      if (req.method === "GET" && !heartbeatPath) {
        const status = queue.getStatus(ticketId, token);
        await reconcileLab(labLifecycle);
        sendJson(res, 200, status);
        return;
      }
      if (req.method === "POST" && heartbeatPath) {
        if (hasRequestBody(req)) {
          req.resume();
          sendJson(res, 400, { error: "request_body_not_supported" });
          return;
        }
        const status = queue.heartbeat(ticketId, token);
        await reconcileLab(labLifecycle);
        sendJson(res, 200, status);
        return;
      }
      if (req.method === "DELETE" && !heartbeatPath) {
        const result = queue.cancel(ticketId, token);
        await reconcileLab(labLifecycle);
        sendJson(res, 200, result);
        return;
      }
    } catch (error) {
      if (error instanceof QueueTicketNotFoundError) {
        await reconcileLab(labLifecycle);
        sendJson(res, 404, { error: "ticket_not_found" });
        return;
      }
      throw error;
    }
  }

  sendJson(res, 404, { error: "not_found" });
}

async function reconcileLab(labLifecycle) {
  if (!labLifecycle) return;
  try {
    await labLifecycle.reconcile();
  } catch (error) {
    throw new LabUnavailableError(error);
  }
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

async function readRequestJson(req, maxBytes, emptyCode) {
  const contentType = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    req.resume();
    throw new RequestInputError(415, "application_json_required");
  }

  const contentLength = Number(req.headers["content-length"] || 0);
  if (contentLength > maxBytes) {
    req.resume();
    throw new RequestInputError(413, "request_body_too_large");
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw new RequestInputError(413, "request_body_too_large");
    }
    chunks.push(chunk);
  }

  if (size === 0) throw new RequestInputError(400, emptyCode);

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestInputError(400, "invalid_json");
  }
}

async function readJoinRequest(req) {
  const body = await readRequestJson(
    req,
    MAX_JOIN_BODY_BYTES,
    "turnstile_token_required",
  );

  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      !Object.hasOwn(body, "turnstileToken") ||
      !Object.hasOwn(body, "topology") ||
      typeof body.turnstileToken !== "string" ||
      body.turnstileToken.length === 0 ||
      body.turnstileToken.length > 4096) {
    throw new RequestInputError(400, "invalid_turnstile_token");
  }

  return {
    turnstileToken: body.turnstileToken,
    topology: validateLiveTopology(body.topology),
  };
}

async function readConsoleRequest(req) {
  const body = await readRequestJson(
    req,
    MAX_CONSOLE_BODY_BYTES,
    "console_request_required",
  );
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      !Object.hasOwn(body, "deviceId") || !Object.hasOwn(body, "command") ||
      typeof body.deviceId !== "string" || !/^d[1-9]\d{0,2}$/.test(body.deviceId) ||
      typeof body.command !== "string" || !CONSOLE_COMMANDS.has(body.command)) {
    throw new RequestInputError(400, "invalid_console_request");
  }
  return body;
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
  const runnerEnabled = process.env.LAB_RUNNER_ENABLED === "true";
  const queue = new SessionQueue();
  const labRunner = runnerEnabled ? createLabRunnerClient() : null;
  const labLifecycle = labRunner
    ? new LabLifecycle({ queue, provisioner: labRunner })
    : null;

  async function start() {
    if (labRunner) await labRunner.cleanupStale();
    const host = process.env.HOST || "127.0.0.1";
    const port = getPort(process.env.PORT);
    const server = createApiServer({
      allowedOrigins: parseAllowedOrigins(process.env.ALLOWED_ORIGINS),
      trustCloudflareProxy: process.env.TRUST_CLOUDFLARE_PROXY === "true",
      queue,
      labLifecycle,
    });

    const expiryTimer = setInterval(() => {
      queue.expire();
      void labLifecycle?.reconcile().catch((error) => {
        console.error("[packetcruise-api] lab lifecycle reconciliation failed", error);
      });
    }, 30_000);
    expiryTimer.unref();
    server.on("close", () => clearInterval(expiryTimer));

    server.listen(port, host, () => {
      console.log(`Packet Cruise API listening on http://${host}:${port}`);
    });

    let stopping = false;
    const stop = (signal) => {
      if (stopping) return;
      stopping = true;
      server.close();
      server.closeAllConnections?.();
      void labLifecycle?.shutdown().catch((error) => {
        console.error(`[packetcruise-api] lab cleanup failed during ${signal}`, error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", () => stop("SIGINT"));
    process.once("SIGTERM", () => stop("SIGTERM"));
  }

  void start().catch((error) => {
    console.error("[packetcruise-api] startup failed", error);
    process.exitCode = 1;
  });
}
