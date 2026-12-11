import { execFile as execFileCallback } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";

import { CONSOLE_COMMANDS, isConsoleCommandFor } from "./console-commands.js";
import { TopologyValidationError, validateLiveTopology } from "./live-topology.js";

const execFile = promisify(execFileCallback);
const MANAGED_LABEL = "com.packetcruise.managed";
const TICKET_LABEL = "com.packetcruise.ticket";
// Every image is built from a Dockerfile in this repository and pinned by tag.
// No user-supplied image name is ever accepted.
const IMAGES = Object.freeze({
  host: "packetcruise-host:1",
  router: "packetcruise-frr:1",
  switch: "packetcruise-ovs:3.1.0",
});
const BODY_LIMIT = 16_384;
const TICKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVICE_ID_PATTERN = /^d[1-9]\d{0,2}$/;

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

/** /30 belongs to the peer, so only /16../30 is meaningful here. */
function networkOf(address, mask) {
  const octets = address.split(".").map(Number);
  const value = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const bits = mask === 0 ? 0 : (0xffffffff << (32 - mask)) >>> 0;
  const net = (value & bits) >>> 0;
  return [24, 16, 8, 0].map((shift) => (net >>> shift) & 255).join(".");
}

export function createLabManager({ docker = createDockerExecutor() } = {}) {
  const topologies = new Map();

  async function waitFor(containerName, argv, label, { attempts = 40, delayMs = 250 } = {}) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        await docker("exec", containerName, ...argv);
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw new Error(`${label} did not become ready in the lab container`, {
      cause: lastError,
    });
  }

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
    try {
      await removeByLabels("container", filters);
      await removeByLabels("network", filters);
    } finally {
      topologies.delete(ticketId);
    }
  }

  function containerNameFor(ticketId, device) {
    return `pc-${ticketId.slice(0, 8)}-${device.type}-${device.id}`;
  }

  function runArgs(device, containerName, networkName, labels) {
    const shared = [
      "run", "--detach",
      "--name", containerName,
      "--network", networkName,
      ...labels,
      "--pids-limit", device.type === "switch" ? "96" : "64",
      "--cap-drop", "ALL",
      // Every node configures interfaces inside its own network namespace only.
      "--cap-add", "NET_ADMIN",
      "--cap-add", "NET_RAW",
      "--security-opt", "no-new-privileges",
      "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
    ];
    const resources = device.type === "switch"
      ? ["--cpus", "0.50", "--memory", "268435456"]
      : device.type === "router"
        ? ["--cpus", "0.35", "--memory", "201326592"]
        : ["--cpus", "0.20", "--memory", "100663296"];
    const writable = device.type === "switch"
      ? [
        "--tmpfs", "/run:rw,noexec,nosuid,size=32m",
        "--tmpfs", "/etc/openvswitch:rw,noexec,nosuid,size=16m",
        "--tmpfs", "/var/lib/openvswitch:rw,noexec,nosuid,size=16m",
        "--tmpfs", "/var/log/openvswitch:rw,noexec,nosuid,size=16m",
      ]
      : device.type === "router"
        ? [
          "--tmpfs", "/run:rw,noexec,nosuid,size=16m",
          "--tmpfs", "/etc/frr:rw,noexec,nosuid,size=8m",
          "--tmpfs", "/var/log/frr:rw,noexec,nosuid,size=16m",
        ]
        : [];

    return [
      ...shared,
      ...resources,
      ...writable,
      "--init",
      "--rm",
      IMAGES[device.type],
      ...(device.type === "switch"
        ? []
        : device.type === "router"
          ? ["router"]
          : ["host"]),
    ];
  }

  async function addressPort(containerName, iface, port) {
    if (port.ip === null) return;
    await docker("exec", containerName, "ip", "addr", "add", `${port.ip}/${port.mask}`, "dev", iface);
  }

  async function configureHost(containerName, device, attachedLinks) {
    const port = device.ports.find((candidate) => candidate.id === attachedLinks[0].ownPort);
    // drop the address Docker assigned so the canvas plan is the only one in use
    await docker("exec", containerName, "ip", "-4", "addr", "flush", "dev", "eth0");
    await docker("exec", containerName, "ip", "link", "set", "eth0", "up");
    await addressPort(containerName, "eth0", port);
    if (device.gateway) {
      await docker("exec", containerName, "ip", "route", "add", "default", "via", device.gateway);
    }
  }

  async function configureSwitch(containerName, device, attachedLinks) {
    await waitFor(containerName, ["ovs-vsctl", "--timeout=5", "show"], "Open vSwitch");
    // netdev (userspace) datapath: a rootless container cannot attach the kernel datapath
    await docker(
      "exec", containerName,
      "ovs-vsctl", "--timeout=10", "add-br", "br0",
      "--", "set", "bridge", "br0", "datapath_type=netdev",
    );
    for (const link of attachedLinks) {
      await docker("exec", containerName, "ip", "addr", "flush", "dev", link.iface);
      await docker("exec", containerName, "ip", "link", "set", link.iface, "up");
      await docker(
        "exec", containerName,
        "ovs-vsctl", "--timeout=10", "add-port", "br0", link.iface,
        "--", "set", "port", link.iface, `tag=${link.vlan}`,
      );
    }
  }

  async function configureRouter(containerName, device, attachedLinks) {
    await waitFor(containerName, ["vtysh", "-c", "show version"], "FRRouting");
    for (const link of attachedLinks) {
      // zebra must own the address plan, so remove what Docker assigned first
      await docker("exec", containerName, "ip", "-4", "addr", "flush", "dev", link.iface);
      await docker("exec", containerName, "ip", "link", "set", link.iface, "up");
      if (link.port.ip === null) continue;
      // zebra owns the interface address so the running config matches the CLI
      await docker(
        "exec", containerName, "vtysh",
        "-c", "configure terminal",
        "-c", `interface ${link.iface}`,
        "-c", `ip address ${link.port.ip}/${link.port.mask}`,
        "-c", "exit",
      );
    }

    const networks = attachedLinks
      .filter((link) => link.port.ip !== null)
      .map((link) => `${networkOf(link.port.ip, link.port.mask)}/${link.port.mask}`);
    if (networks.length) {
      await docker(
        "exec", containerName, "vtysh",
        "-c", "configure terminal",
        "-c", "router ospf",
        ...networks.flatMap((network) => ["-c", `network ${network} area 0`]),
        "-c", "exit",
      );
    }
    await docker("exec", containerName, "sysctl", "-w", "net.ipv4.ip_forward=1");
  }

  return {
    async create(ticketId, inputTopology) {
      assertTicketId(ticketId);
      const topology = validateLiveTopology(inputTopology);
      const prefix = `pc-${ticketId.slice(0, 8)}`;
      const labels = [
        "--label", `${MANAGED_LABEL}=true`,
        "--label", `${TICKET_LABEL}=${ticketId}`,
      ];

      await cleanupTicket(ticketId);
      try {
        for (const type of new Set(topology.devices.map((device) => device.type))) {
          await docker("image", "inspect", IMAGES[type]);
        }

        const networkNames = new Map();
        for (const link of topology.links) {
          const networkName = `${prefix}-link-${link.id}`;
          networkNames.set(link.id, networkName);
          await docker(
            "network", "create",
            "--driver", "bridge",
            "--internal",
            ...labels,
            networkName,
          );
        }

        for (const device of topology.devices) {
          const attachedLinks = topology.links
            .filter((link) => link.a.node === device.id || link.b.node === device.id)
            .map((link, index) => {
              const ownEndpoint = link.a.node === device.id ? link.a : link.b;
              return {
                id: link.id,
                iface: `eth${index}`,
                vlan: device.ports.find((port) => port.id === ownEndpoint.port)?.vlan ?? 1,
                port: device.ports.find((port) => port.id === ownEndpoint.port),
                ownPort: ownEndpoint.port,
              };
            });

          const containerName = containerNameFor(ticketId, device);
          await docker(...runArgs(device, containerName, networkNames.get(attachedLinks[0].id), labels));

          for (const link of attachedLinks.slice(1)) {
            await docker("network", "connect", networkNames.get(link.id), containerName);
          }

          if (device.type === "switch") {
            await configureSwitch(containerName, device, attachedLinks);
          } else if (device.type === "router") {
            await configureRouter(containerName, device, attachedLinks);
          } else {
            await configureHost(containerName, device, attachedLinks);
          }
        }
        topologies.set(ticketId, topology);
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
    async console(ticketId, deviceId, command) {
      assertTicketId(ticketId);
      if (!DEVICE_ID_PATTERN.test(deviceId)) {
        throw new Error("Invalid console request");
      }
      const topology = topologies.get(ticketId);
      const device = topology?.devices.find((candidate) => candidate.id === deviceId);
      if (!device) throw new Error("Device is not part of the active lab");
      if (!isConsoleCommandFor(device.type, command)) {
        throw new Error("Invalid console request");
      }
      const output = await docker(
        "exec", containerNameFor(ticketId, device), ...CONSOLE_COMMANDS[command].argv,
      );
      return {
        output: output.replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "").slice(0, 16_000),
      };
    },
    destroy: cleanupTicket,
    async cleanupStale() {
      await removeByLabels("container", [`label=${MANAGED_LABEL}=true`]);
      await removeByLabels("network", [`label=${MANAGED_LABEL}=true`]);
      topologies.clear();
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
        if (!body || Object.keys(body).length !== 2 ||
            !Object.hasOwn(body, "ticketId") || !Object.hasOwn(body, "topology")) {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }
        try {
          assertTicketId(body.ticketId);
        } catch {
          sendJson(res, 400, { error: "invalid_ticket_id" });
          return;
        }
        let topology;
        try {
          topology = validateLiveTopology(body.topology);
        } catch (error) {
          if (error instanceof TopologyValidationError) {
            sendJson(res, 400, { error: error.code });
            return;
          }
          throw error;
        }
        await manager.create(body.ticketId, topology);
        sendJson(res, 201, { ok: true });
        return;
      }

      const consoleRoute = pathname.match(
        /^\/internal\/labs\/([0-9a-f-]{36})\/console$/i,
      );
      if (req.method === "POST" && consoleRoute) {
        const body = await readJsonBody(req);
        if (!body || Object.keys(body).length !== 2 ||
            !Object.hasOwn(body, "deviceId") || !Object.hasOwn(body, "command") ||
            typeof body.deviceId !== "string" || !DEVICE_ID_PATTERN.test(body.deviceId) ||
            typeof body.command !== "string" ||
            !Object.hasOwn(CONSOLE_COMMANDS, body.command)) {
          sendJson(res, 400, { error: "invalid_console_request" });
          return;
        }
        try {
          assertTicketId(consoleRoute[1]);
        } catch {
          sendJson(res, 400, { error: "invalid_ticket_id" });
          return;
        }
        const result = await manager.console(
          consoleRoute[1],
          body.deviceId,
          body.command,
        );
        sendJson(res, 200, result);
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
