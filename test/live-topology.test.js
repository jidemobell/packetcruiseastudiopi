import assert from "node:assert/strict";
import test from "node:test";

import {
  TopologyValidationError,
  validateLiveTopology,
} from "../src/live-topology.js";

function switchPorts(vlan = 1) {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `eth${index + 1}`,
    vlan,
    ip: null,
    mask: null,
  }));
}

function host(id, name, { ip = "10.1.0.10", gateway = null } = {}) {
  return {
    id,
    type: "host",
    name,
    ports: [{ id: "eth1", vlan: 1, ip, mask: ip === null ? null : 24 }],
    gateway,
  };
}

function router(id, name, [first, second]) {
  const ports = [1, 2, 3, 4].map((index) => {
    const ip = index === 1 ? first : index === 2 ? second : null;
    return { id: `eth${index}`, vlan: 1, ip, mask: ip === null ? null : 24 };
  });
  return { id, type: "router", name, ports };
}

function sw(id, name, vlan = 1) {
  return { id, type: "switch", name, ports: switchPorts(vlan) };
}

function link(id, a, aPort, b, bPort) {
  return { id, a: { node: a, port: aPort }, b: { node: b, port: bPort } };
}

function base() {
  return {
    devices: [host("d1", "pc1"), host("d2", "pc2", { ip: "10.1.0.11" }), sw("d3", "sw1")],
    links: [
      link("l1", "d1", "eth1", "d3", "eth1"),
      link("l2", "d2", "eth1", "d3", "eth2"),
    ],
  };
}

test("a valid host and switch topology is normalized to deployment fields", () => {
  const topology = validateLiveTopology(base());

  assert.equal(topology.devices.length, 3);
  assert.equal(topology.links.length, 2);
  assert.deepEqual(Object.keys(topology.devices[0]).sort(),
    ["gateway", "id", "name", "ports", "type"]);
  assert.deepEqual(Object.keys(topology.links[0]).sort(), ["a", "b", "id"]);
});

test("routers are accepted and keep their interface addressing", () => {
  const topology = validateLiveTopology({
    devices: [
      host("d1", "pc1", { ip: "10.1.0.10", gateway: "10.1.0.1" }),
      router("d2", "r1", ["10.1.0.1", "10.2.0.1"]),
      host("d3", "pc2", { ip: "10.2.0.10", gateway: "10.2.0.1" }),
    ],
    links: [
      link("l1", "d1", "eth1", "d2", "eth1"),
      link("l2", "d2", "eth2", "d3", "eth1"),
    ],
  });

  const r1 = topology.devices.find((device) => device.id === "d2");
  assert.equal(r1.type, "router");
  assert.equal(r1.ports[0].ip, "10.1.0.1");
  assert.equal(r1.ports[3].ip, null);
  assert.equal(topology.devices.find((device) => device.id === "d1").gateway, "10.1.0.1");
});

test("unknown fields and unsupported device types are rejected", () => {
  const withExtra = base();
  withExtra.image = "alpine";
  assert.throws(() => validateLiveTopology(withExtra), /invalid_topology/);

  const withL3 = base();
  withL3.devices[1].type = "l3switch";
  assert.throws(() => validateLiveTopology(withL3), /unsupported_device_type/);

  const withExtraDeviceField = base();
  withExtraDeviceField.devices[0].ip = "10.0.0.1";
  assert.throws(() => validateLiveTopology(withExtraDeviceField), /invalid_device/);
});

test("a host is required and a forwarding device is required", () => {
  const hostsOnly = {
    devices: [host("d1", "pc1"), host("d2", "pc2", { ip: "10.1.0.11" })],
    links: [link("l1", "d1", "eth1", "d2", "eth1")],
  };
  assert.throws(() => validateLiveTopology(hostsOnly), /live_switch_required/);

  const switchOnly = {
    devices: [sw("d1", "sw1")],
    links: [],
  };
  assert.throws(() => validateLiveTopology(switchOnly), /live_host_required/);
});

test("loops, disconnected devices, and reused ports are rejected", () => {
  const looped = base();
  looped.links.push(link("l3", "d1", "eth1", "d2", "eth1"));
  assert.throws(() => validateLiveTopology(looped), /invalid_link|topology_loop/);

  const triangle = {
    devices: [sw("d1", "sw1"), sw("d2", "sw2"), host("d3", "pc1")],
    links: [
      link("l1", "d3", "eth1", "d1", "eth1"),
      link("l2", "d1", "eth2", "d2", "eth1"),
      link("l3", "d2", "eth2", "d1", "eth3"),
    ],
  };
  assert.throws(() => validateLiveTopology(triangle), /topology_loop/);

  const orphan = base();
  orphan.devices.push(host("d4", "pc3"));
  assert.throws(() => validateLiveTopology(orphan), /topology_disconnected/);
});

test("switch-to-switch cables must agree on VLAN, and VLANs are allow-listed", () => {
  const mismatched = {
    devices: [host("d1", "pc1"), sw("d2", "sw1"), sw("d3", "sw2", 20)],
    links: [
      link("l1", "d1", "eth1", "d2", "eth1"),
      link("l2", "d2", "eth2", "d3", "eth1"),
    ],
  };
  assert.throws(() => validateLiveTopology(mismatched), /vlan_mismatch/);

  const badVlan = base();
  badVlan.devices[0].ports[0].vlan = 4000;
  assert.throws(() => validateLiveTopology(badVlan), /invalid_device/);
});

test("addresses outside the canvas plan are refused", () => {
  for (const bad of ["192.168.0.1", "10.1.0.0", "10.1.0.255", "10.1.0", "10.1.0.01", "10.1.0.300"]) {
    const topology = base();
    topology.devices[0].ports[0].ip = bad;
    assert.throws(() => validateLiveTopology(topology), /invalid_addressing/, bad);
  }

  const badGateway = base();
  badGateway.devices[0].gateway = "192.168.0.1";
  assert.throws(() => validateLiveTopology(badGateway), /invalid_addressing/);

  const badMask = base();
  badMask.devices[0].ports[0].mask = 8;
  assert.throws(() => validateLiveTopology(badMask), /invalid_addressing/);
});

test("a switch port may never carry an address", () => {
  const topology = base();
  topology.devices[2].ports[0].ip = "10.9.9.9";
  topology.devices[2].ports[0].mask = 24;
  assert.throws(() => validateLiveTopology(topology), /invalid_addressing/);
});

test("an unaddressed host or router is refused rather than deployed inert", () => {
  const unaddressedHost = base();
  unaddressedHost.devices[0].ports[0].ip = null;
  unaddressedHost.devices[0].ports[0].mask = null;
  assert.throws(() => validateLiveTopology(unaddressedHost), /invalid_addressing/);

  const unaddressedRouter = {
    devices: [
      host("d1", "pc1"),
      router("d2", "r1", [null, null]),
      host("d3", "pc2"),
    ],
    links: [
      link("l1", "d1", "eth1", "d2", "eth1"),
      link("l2", "d2", "eth2", "d3", "eth1"),
    ],
  };
  assert.throws(() => validateLiveTopology(unaddressedRouter), /invalid_addressing/);
});

test("device limits are enforced per type", () => {
  const devices = [host("d1", "pc1")];
  const links = [];
  let previous = "d1";
  for (let index = 0; index < 7; index += 1) {
    const id = `d${index + 2}`;
    devices.push(sw(id, `sw${index + 1}`));
    links.push(link(`l${index + 1}`, previous, "eth1", id, "eth1"));
    previous = id;
  }
  assert.throws(() => validateLiveTopology({ devices, links }), /topology_too_large/);

  const manyRouters = [host("d1", "pc1")];
  const routerLinks = [];
  let prev = "d1";
  for (let index = 0; index < 4; index += 1) {
    const id = `d${index + 2}`;
    manyRouters.push(router(id, `r${index + 1}`, [`10.${index + 1}.0.1`, `10.${index + 2}.0.1`]));
    routerLinks.push(link(`l${index + 1}`, prev, "eth1", id, "eth1"));
    prev = id;
  }
  assert.throws(
    () => validateLiveTopology({ devices: manyRouters, links: routerLinks }),
    /topology_too_large/,
  );
});

test("validation errors carry a stable code for the API response", () => {
  try {
    validateLiveTopology({ devices: [], links: [] });
    assert.fail("expected validation to fail");
  } catch (error) {
    assert.ok(error instanceof TopologyValidationError);
    assert.equal(error.code, "live_host_required");
  }
});
