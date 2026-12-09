import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import {
  createLabManager,
  createLabRunnerServer,
} from "../src/lab-runner.js";
import {
  cable,
  hostDevice,
  hostRouterHostTopology,
  switchDevice,
  twoHostSwitchTopology,
} from "../test-support/fixtures.js";

const TICKET_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_TICKET_ID = "00000000-0000-4000-8000-000000000002";
const TOKEN = "0123456789abcdef0123456789abcdef";
const PREFIX = `pc-${TICKET_ID.slice(0, 8)}`;

test("lab creation deploys one container per device on isolated per-cable networks", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  await manager.create(TICKET_ID, twoHostSwitchTopology());

  const networks = calls.filter((args) => args[0] === "network" && args[1] === "create");
  const containers = calls.filter((args) => args[0] === "run");
  assert.equal(networks.length, 2);
  assert.equal(containers.length, 3);
  for (const args of networks) {
    assert.ok(args.includes("--internal"));
    assert.ok(args.some((arg) => arg.includes(TICKET_ID)));
  }

  const byName = new Map(containers.map((args) => [args[args.indexOf("--name") + 1], args]));
  const host = byName.get(`${PREFIX}-host-d1`);
  const sw = byName.get(`${PREFIX}-switch-d3`);
  assert.ok(host, "missing host container");
  assert.ok(sw, "missing switch container");

  for (const args of containers) {
    for (const flag of ["--cpus", "--memory", "--pids-limit", "--read-only", "--security-opt"]) {
      assert.ok(args.includes(flag), `missing ${flag}`);
    }
    assert.ok(args.includes("--cap-drop"));
    assert.ok(!args.includes("--publish"));
    assert.ok(!args.includes("-p"));
    assert.ok(!args.includes("--privileged"));
    assert.ok(!args.some((arg) => arg === "host-ns" || arg.startsWith("--pid=host")));
    assert.ok(args.some((arg) => arg.includes(TICKET_ID)));
  }

  // every node configures only its own namespace, so NET_ADMIN/NET_RAW are the
  // only capabilities any of them gets back
  for (const args of containers) {
    const added = args.filter((_, index) => args[index - 1] === "--cap-add");
    assert.deepEqual(added.sort(), ["NET_ADMIN", "NET_RAW"]);
  }

  // Address configuration needs effective NET_ADMIN, which Docker only grants
  // to the container's initial user; rootless Docker maps that to an
  // unprivileged host UID, so no host runs as root.
  assert.ok(!host.includes("--user"), "hosts run as container root under rootless Docker");
});

test("lab creation uses only repository-built images", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  await manager.create(TICKET_ID, hostRouterHostTopology());

  const images = calls
    .filter((args) => args[0] === "run")
    .map((args) => args[args.length - 2] ?? args[args.length - 1]);
  assert.ok(images.every((image) => /^packetcruise-(host|frr|ovs):/.test(image)), images.join(","));
  const inspected = calls.filter((args) => args[0] === "image" && args[1] === "inspect");
  assert.equal(inspected.length, 2, "one pull-check per distinct device type");
});

test("host provisioning applies the canvas address and default gateway", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  await manager.create(TICKET_ID, hostRouterHostTopology());

  const hostName = `${PREFIX}-host-d1`;
  const hostExecs = calls.filter((args) => args[0] === "exec" && args[1] === hostName);
  assert.ok(hostExecs.some((args) => args.includes("10.1.0.10/24")));
  assert.ok(hostExecs.some((args) => args.includes("default") && args.includes("10.1.0.1")));
  assert.ok(hostExecs.some((args) => args.includes("flush")), "docker's own address is cleared");
});

test("router provisioning programs interface addresses and OSPF in FRR", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  await manager.create(TICKET_ID, hostRouterHostTopology());

  const routerName = `${PREFIX}-router-d2`;
  const routerExecs = calls.filter((args) => args[0] === "exec" && args[1] === routerName);
  const flat = routerExecs.map((args) => args.join(" "));

  assert.ok(flat.some((line) => line.includes("ip address 10.1.0.1/24")), "first interface addressed");
  assert.ok(flat.some((line) => line.includes("ip address 10.2.0.1/24")), "second interface addressed");
  assert.ok(flat.some((line) => line.includes("router ospf")), "ospf enabled");
  assert.ok(flat.some((line) => line.includes("network 10.1.0.0/24 area 0")));
  assert.ok(flat.some((line) => line.includes("network 10.2.0.0/24 area 0")));
  assert.ok(flat.some((line) => line.includes("net.ipv4.ip_forward=1")));
  assert.ok(routerExecs.some((args) => args.includes("vtysh") && args.includes("show version")),
    "router waits for FRR before configuring it");
});

test("one router is created per canvas router, not per cable", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  await manager.create(TICKET_ID, hostRouterHostTopology());
  const routers = calls.filter((args) =>
    args[0] === "run" && args.some((arg) => arg === `${PREFIX}-router-d2`)
  );
  assert.equal(routers.length, 1);
});

test("switch provisioning creates one tagged OVS port per attached cable", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });
  const topology = twoHostSwitchTopology();
  topology.devices[1].ports[0].vlan = 20;
  topology.devices[2].ports[1].vlan = 20;

  await manager.create(TICKET_ID, topology);

  const execs = calls.filter((args) => args[0] === "exec");
  assert.ok(execs.some((args) => args.includes("add-br") && args.includes("br0")));
  const adds = execs.filter((args) => args.includes("add-port"));
  assert.equal(adds.length, 2);
  assert.ok(adds.some((args) => args.includes("tag=1")));
  assert.ok(adds.some((args) => args.includes("tag=20")));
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

  await assert.rejects(manager.create(TICKET_ID, twoHostSwitchTopology()), /container failed/);
  assert.ok(calls.some((args) => args[0] === "ps"));
  assert.ok(calls.some((args) => args[0] === "network" && args[1] === "ls"));
});

test("provisioning fails closed and cleans up when Open vSwitch never becomes ready", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      if (args[0] === "exec" && args.includes("show")) {
        throw new Error("ovsdb not ready");
      }
      return "";
    },
  });

  await assert.rejects(
    manager.create(TICKET_ID, twoHostSwitchTopology()),
    /Open vSwitch did not become ready/,
  );
  assert.ok(calls.some((args) => args[0] === "ps"), "partial containers must be removed");

  await assert.rejects(manager.console(TICKET_ID, "d3", "show"), /not part of the active lab/);
});

test("provisioning fails closed when FRRouting never becomes ready", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      if (args[0] === "exec" && args.some((arg) => arg === "show version")) {
        throw new Error("zebra not up");
      }
      return "";
    },
  });

  await assert.rejects(
    manager.create(TICKET_ID, hostRouterHostTopology()),
    /FRRouting did not become ready/,
  );
  assert.ok(calls.some((args) => args[0] === "ps"));
});

test("lab creation rejects topologies outside the live profile", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  const withL3 = twoHostSwitchTopology();
  withL3.devices[1].type = "l3switch";
  await assert.rejects(manager.create(TICKET_ID, withL3), /unsupported_device_type/);

  const mismatched = {
    devices: [
      hostDevice("d1", "pc1", "10.1.0.10"),
      switchDevice("d2", "sw1"),
      switchDevice("d3", "sw2", 20),
      hostDevice("d4", "pc2", "10.1.0.11"),
    ],
    links: [
      cable("l1", "d1", "eth1", "d2", "eth1"),
      cable("l2", "d2", "eth2", "d3", "eth1"),
      cable("l3", "d3", "eth2", "d4", "eth1"),
    ],
  };
  await assert.rejects(manager.create(TICKET_ID, mismatched), /vlan_mismatch/);

  await assert.rejects(manager.create(TICKET_ID, undefined), /invalid_topology/);
  assert.deepEqual(calls, []);
});

test("runner rejects unauthenticated and malformed requests", async () => {
  const calls = [];
  const manager = {
    async create(ticketId) { calls.push(["create", ticketId]); },
    async destroy(ticketId) { calls.push(["destroy", ticketId]); },
    async console(...args) { calls.push(["console", ...args]); },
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
    const unauthorized = await fetch(`${baseUrl}/internal/cleanup`, { method: "POST" });
    const unknownField = await fetch(`${baseUrl}/internal/labs`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ticketId: TICKET_ID,
        topology: twoHostSwitchTopology(),
        image: "untrusted/image",
      }),
    });
    const badTopology = await fetch(`${baseUrl}/internal/labs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ticketId: TICKET_ID, topology: { devices: [], links: [] } }),
    });
    const arbitraryCommand = await fetch(`${baseUrl}/internal/labs/${TICKET_ID}/console`, {
      method: "POST",
      headers,
      body: JSON.stringify({ deviceId: "d3", command: "sh -c id" }),
    });

    assert.equal(unauthorized.status, 401);
    assert.equal(unknownField.status, 400);
    assert.equal(badTopology.status, 400);
    assert.equal(arbitraryCommand.status, 400);
    assert.deepEqual(calls, []);
  } finally {
    server.close();
  }
});

test("runner creates, consoles, and tears down only the requested ticket", async () => {
  const calls = [];
  const manager = {
    async create(ticketId, topology) { calls.push(["create", ticketId, topology]); },
    async destroy(ticketId) { calls.push(["destroy", ticketId]); },
    async console(...args) { calls.push(["console", ...args]); return { output: "br0" }; },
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
      body: JSON.stringify({ ticketId: TICKET_ID, topology: twoHostSwitchTopology() }),
    });
    const consoleCall = await fetch(`${baseUrl}/internal/labs/${TICKET_ID}/console`, {
      method: "POST",
      headers,
      body: JSON.stringify({ deviceId: "d3", command: "mac-table" }),
    });
    const removed = await fetch(`${baseUrl}/internal/labs/${TICKET_ID}`, {
      method: "DELETE",
      headers,
    });

    assert.equal(created.status, 201);
    assert.equal(consoleCall.status, 200);
    assert.deepEqual(await consoleCall.json(), { output: "br0" });
    assert.equal(removed.status, 200);
    assert.deepEqual(calls, [
      ["create", TICKET_ID, twoHostSwitchTopology()],
      ["console", TICKET_ID, "d3", "mac-table"],
      ["destroy", TICKET_ID],
    ]);
  } finally {
    server.close();
  }
});

test("console runs fixed read-only commands on the right device type", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      if (args[0] === "exec" && args.includes("fdb/show")) {
        return "port  VLAN  MAC                Age\n 1    1     02:00:00:00:00:01  1\n\u0007";
      }
      if (args[0] === "exec" && args.includes("show ip route")) {
        return "Codes: K - kernel\nO   10.2.0.0/24 [110/10] via 10.1.0.2\n";
      }
      return "";
    },
  });

  await manager.create(TICKET_ID, twoHostSwitchTopology());
  const mac = await manager.console(TICKET_ID, "d3", "mac-table");
  assert.ok(!mac.output.includes("\u0007"));
  assert.match(mac.output, /02:00:00:00:00:01/);

  await manager.create(TICKET_ID, hostRouterHostTopology());
  const route = await manager.console(TICKET_ID, "d2", "ip-route");
  assert.match(route.output, /10\.2\.0\.0\/24/);
  assert.ok(calls.some((args) => args.includes("show ip route")));
});

test("console refuses unknown devices, hosts, mismatched commands, and other tickets", async () => {
  const calls = [];
  const manager = createLabManager({
    docker: async (...args) => {
      calls.push(args);
      return "";
    },
  });

  await manager.create(TICKET_ID, hostRouterHostTopology());
  const before = calls.length;

  // hosts have no console; the API rejects them earlier, this is the runner guard
  await assert.rejects(manager.console(TICKET_ID, "d1", "show"), /Invalid console request/);
  await assert.rejects(manager.console(TICKET_ID, "d99", "show"), /not part of the active lab/);
  // d3 is the other host in this topology, so it has no routing console either
  await assert.rejects(manager.console(TICKET_ID, "d3", "ip-route"), /Invalid console request/);
  await assert.rejects(manager.console(TICKET_ID, "d2", "mac-table"), /Invalid console request/);
  await assert.rejects(manager.console(TICKET_ID, "d2", "restart"), /Invalid console request/);
  await assert.rejects(manager.console(OTHER_TICKET_ID, "d2", "ip-route"), /not part of the active lab/);
  assert.equal(calls.length, before);
});

test("destroying a lab clears its console authorization", async () => {
  const manager = createLabManager({ docker: async () => "" });

  await manager.create(TICKET_ID, hostRouterHostTopology());
  await manager.destroy(TICKET_ID);

  await assert.rejects(manager.console(TICKET_ID, "d2", "ip-route"), /not part of the active lab/);
});
