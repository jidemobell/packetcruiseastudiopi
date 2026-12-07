import { execFile as execFileCallback } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const MANAGED_LABEL = "com.packetcruise.managed";
const TICKET_LABEL = "com.packetcruise.ticket";
const IMAGE = "busybox@sha256:b7f3d86d6e84fc17718c48bcde1450807faa2d56704205c697b4bd5df7b9e29f";
const BODY_LIMIT = 1024;
const TICKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertTicketId(ticketId) {
  if (typeof ticketId !== "string" || !TICKET_ID_PATTERN.test(ticketId)) {
    throw new Error("Invalid ticket ID");
  }
}

function parseDockerIds(output) {
  const ids = output.split(/\s+/).filter(Boolean);
  if (ids.some((id) => !/^[a-f0-9]{12,64}$/i.test(id))) {
    throw new Error("Docker returned an invalid resource ID");
  }
  return ids;
}

function createDockerExecutor({
  dockerPath = process.env.DOCKER_BIN || "/home/packetcruise-lab/bin/docker",
  env = process.env,
} = {}) {
  return async (...args) => {
    const { stdout } = await execFile(dockerPath, args, {
      env,
      timeout: 60_000,
      maxBuffer: 256 * 1024,
    });
    return stdout.trim();
  };
}

export function createLabManager({ docker = createDockerExecutor() } = {}) {
  async function removeByLabels(kind, filters) {
    const args = kind === "container"
      ? ["ps", "--all", "--quiet", ...filters.map((filter) => ["--filter", filter]).flat()]
      : ["network", "ls", "--quiet", ...filters.map((filter) => ["--filter", filter]).flat()];
    const ids = parseDockerIds(await docker(...args));
    for (const id of ids) {
      await docker(kind === "container" ? "rm" : "network", ...(kind === "container" ? ["--force", id] : ["rm", id]));
    }
  }

  async function cleanupTicket(ticketId) {
    assertTicketId(ticketId);
    const filters = [`label=${TICKET_LABEL}=${ticketId}`];
    await removeByLabels("container", filters);
    await removeByLabels("network", filters);
  }

  return {
    async create(ticketId) {
      assertTicketId(ticketId);
      const networkName = `pc-lab-${ticketId}`;
      const labels = [
        "--label", `${MANAGED_LABEL}=true`,
        "--label", `${TICKET_LABEL}=${ticketId}`,
      ];

      await cleanupTicket(ticketId);
      try {
        await docker("image", "inspect", IMAGE);
        await docker(
          "network", "create",
          "--driver", "bridge",
          "--internal",
          ...labels,
          networkName,
        );
        for (const host of ["host-a", "host-b"]) {
          await docker(
            "run", "--detach",
            "--name", `${networkName}-${host}`,
            "--network", networkName,
            "--network-alias", host,
            ...labels,
            "--cpus", "0.25",
            "--memory", "134217728",
            "--pids-limit", "64",
            "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "--read-only",
            "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
            "--user", "10000:10000",
            "--init",
            "--rm",
            IMAGE,
            "sleep", "1800",
          );
        }
      } catch (error) {
        try {
          await cleanupTicket(ticketId);
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "Lab creation failed and partial resources could not be removed",
          );
        }
        throw error;
      }
    },
    destroy: cleanupTicket,
    async cleanupStale() {
      await removeByLabels("container", [`label=${MANAGED_LABEL}=true`]);
      await removeByLabels("network", [`label=${MANAGED_LABEL}=true`]);
    },
  };
}

async function readJsonBody(req) {
  const contentType = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    req.resume();
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

function hasValidAuthorization(header, token) {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function createLabRunnerServer({
  token = process.env.LAB_RUNNER_TOKEN,
  manager = createLabManager(),
} = {}) {
  if (typeof token !== "string" || Buffer.byteLength(token) < 32) {
    throw new Error("LAB_RUNNER_TOKEN must contain at least 32 bytes");
  }

  const server = createServer(async (req, res) => {
    if (!hasValidAuthorization(req.headers.authorization, token)) {
      req.resume();
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    try {
      if (req.method === "POST" && pathname === "/internal/labs") {
        const body = await readJsonBody(req);
        if (!body || Object.keys(body).length !== 1) {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }
        try {
          assertTicketId(body.ticketId);
        } catch {
          sendJson(res, 400, { error: "invalid_ticket_id" });
          return;
        }
        await manager.create(body.ticketId);
        sendJson(res, 201, { ok: true });
        return;
      }

      if (req.method === "DELETE" && pathname.startsWith("/internal/labs/")) {
        const ticketId = pathname.slice("/internal/labs/".length);
        try {
          assertTicketId(ticketId);
        } catch {
          sendJson(res, 400, { error: "invalid_ticket_id" });
          return;
        }
        await manager.destroy(ticketId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "POST" && pathname === "/internal/cleanup") {
        await manager.cleanupStale();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      console.error("[packetcruise-lab-runner] operation failed", error);
      sendJson(res, 503, { error: "runner_unavailable" });
    }
  });
  server.requestTimeout = 70_000;
  server.headersTimeout = 10_000;
  return server;
}

if (process.argv[1] && process.argv[1].endsWith("/lab-runner.js")) {
  const host = process.env.LAB_RUNNER_HOST || "127.0.0.1";
  const port = Number(process.env.LAB_RUNNER_PORT || 8788);
  if (host !== "127.0.0.1") {
    throw new Error("The lab runner must bind to 127.0.0.1");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("LAB_RUNNER_PORT must be a valid TCP port");
  }
  createLabRunnerServer().listen(port, host, () => {
    console.log(`Packet Cruise lab runner listening on http://${host}:${port}`);
  });
}
