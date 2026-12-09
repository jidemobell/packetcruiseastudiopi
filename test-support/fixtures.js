// Shared valid live-topology fixtures used by the runner, server, and topology
// tests. Addresses follow the canvas plan (10.N.0.0/24).

export function switchPorts(vlan = 1) {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `eth${index + 1}`,
    vlan,
    ip: null,
    mask: null,
  }));
}

export function hostDevice(id, name, ip, gateway = null) {
  return {
    id,
    type: "host",
    name,
    ports: [{ id: "eth1", vlan: 1, ip, mask: ip === null ? null : 24 }],
    gateway,
  };
}

export function switchDevice(id, name, vlan = 1) {
  return { id, type: "switch", name, ports: switchPorts(vlan) };
}

export function routerDevice(id, name, addresses) {
  return {
    id,
    type: "router",
    name,
    ports: [1, 2, 3, 4].map((index) => {
      const ip = addresses[index - 1] ?? null;
      return { id: `eth${index}`, vlan: 1, ip, mask: ip === null ? null : 24 };
    }),
  };
}

export function cable(id, a, aPort, b, bPort) {
  return { id, a: { node: a, port: aPort }, b: { node: b, port: bPort } };
}

/** pc1 -- sw1 -- pc2 */
export function twoHostSwitchTopology() {
  return {
    devices: [
      hostDevice("d1", "pc1", "10.1.0.10"),
      hostDevice("d2", "pc2", "10.1.0.11"),
      switchDevice("d3", "sw1"),
    ],
    links: [
      cable("l1", "d1", "eth1", "d3", "eth1"),
      cable("l2", "d2", "eth1", "d3", "eth2"),
    ],
  };
}

/** pc1 -- r1 -- pc2, exercising hosted addressing and a default gateway. */
export function hostRouterHostTopology() {
  return {
    devices: [
      hostDevice("d1", "pc1", "10.1.0.10", "10.1.0.1"),
      routerDevice("d2", "r1", ["10.1.0.1", "10.2.0.1"]),
      hostDevice("d3", "pc2", "10.2.0.10", "10.2.0.1"),
    ],
    links: [
      cable("l1", "d1", "eth1", "d2", "eth1"),
      cable("l2", "d2", "eth2", "d3", "eth1"),
    ],
  };
}
