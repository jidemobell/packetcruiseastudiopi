const DEVICE_ID = /^d[1-9]\d{0,2}$/;
const LINK_ID = /^l[1-9]\d{0,2}$/;
const DEVICE_NAME = /^[A-Za-z0-9._-]{1,24}$/;
const VLAN_IDS = new Set([1, 10, 20, 30]);
const PORT_COUNTS = { host: 1, switch: 6, router: 4 };
const MAX_DEVICES = 8;
const MAX_LINKS = 7;
const MAX_HOSTS = 6;
const MAX_SWITCHES = 4;
const MAX_ROUTERS = 3;

export class TopologyValidationError extends Error {
  constructor(code) {
    super(code);
    this.name = "TopologyValidationError";
    this.code = code;
  }
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function invalid(code = "invalid_topology") {
  throw new TopologyValidationError(code);
}

// Only the address plan Packet Cruise itself generates is accepted: private
// 10/8 space, canonical dotted quads, and a usable host address.
function isValidAddress(value, { allowNull }) {
  if (value === null) return allowNull;
  if (typeof value !== "string" || value.length > 15) return false;
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  if (octets[0] !== 10) return false;
  // .0 is a network address and .255 a broadcast address on the /24 plan
  return octets[3] !== 0 && octets[3] !== 255;
}

function normalizePort(port, index, type) {
  if (!exactKeys(port, ["id", "vlan", "ip", "mask"]) ||
      port.id !== `eth${index + 1}` ||
      !Number.isInteger(port.vlan) || !VLAN_IDS.has(port.vlan)) {
    invalid("invalid_device");
  }
  if (type === "switch") {
    // a Layer 2 port never holds an address
    if (port.ip !== null || port.mask !== null) invalid("invalid_addressing");
    return { id: port.id, vlan: port.vlan, ip: null, mask: null };
  }
  if (port.ip === null) {
    if (port.mask !== null) invalid("invalid_device");
    return { id: port.id, vlan: port.vlan, ip: null, mask: null };
  }
  return { id: port.id, vlan: port.vlan, ip: port.ip, mask: port.mask };
}

function assertAddressing(port) {
  if (port.ip === null) return;
  if (!isValidAddress(port.ip, { allowNull: false }) ||
      !Number.isInteger(port.mask) || port.mask < 16 || port.mask > 30) {
    invalid("invalid_addressing");
  }
}

export function validateLiveTopology(input) {
  if (!exactKeys(input, ["devices", "links"]) ||
      !Array.isArray(input.devices) || !Array.isArray(input.links)) {
    invalid();
  }
  if (input.devices.length > MAX_DEVICES || input.links.length > MAX_LINKS) {
    invalid("topology_too_large");
  }

  const devices = [];
  const byId = new Map();
  for (const device of input.devices) {
    if (typeof device.id !== "string" || !DEVICE_ID.test(device.id) ||
        typeof device.name !== "string" || !DEVICE_NAME.test(device.name) ||
        !Array.isArray(device.ports)) {
      invalid("invalid_device");
    }
    if (!Object.hasOwn(PORT_COUNTS, device.type)) {
      invalid("unsupported_device_type");
    }
    if (byId.has(device.id)) invalid("invalid_device");

    const expectedKeys = device.type === "host"
      ? ["id", "type", "name", "ports", "gateway"]
      : ["id", "type", "name", "ports"];
    if (!exactKeys(device, expectedKeys)) invalid("invalid_device");

    const portCount = PORT_COUNTS[device.type];
    if (device.ports.length !== portCount) invalid("invalid_device");
    const ports = device.ports.map((port, index) =>
      normalizePort(port, index, device.type)
    );

    let gateway = null;
    if (device.type === "host") {
      gateway = device.gateway ?? null;
    }

    const normalized = { id: device.id, type: device.type, name: device.name, ports };
    if (device.type === "host") normalized.gateway = gateway;
    devices.push(normalized);
    byId.set(normalized.id, normalized);
  }

  if (!devices.some((device) => device.type === "host")) {
    invalid("live_host_required");
  }
  if (!devices.some((device) => device.type !== "host")) {
    invalid("live_switch_required");
  }

  const counts = { host: 0, switch: 0, router: 0 };
  for (const device of devices) counts[device.type] += 1;
  if (counts.host > MAX_HOSTS || counts.switch > MAX_SWITCHES ||
      counts.router > MAX_ROUTERS) {
    invalid("topology_too_large");
  }

  // Addressing is validated after the graph, so an uncabled node reports the
  // actionable "connect it" error instead of "needs an address".

  const links = [];
  const linkIds = new Set();
  const usedPorts = new Set();
  const connectedDevices = new Set();
  const parent = new Map(devices.map((device) => [device.id, device.id]));
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    let current = id;
    while (parent.get(current) !== root) {
      const next = parent.get(current);
      parent.set(current, root);
      current = next;
    }
    return root;
  };

  for (const link of input.links) {
    if (!exactKeys(link, ["id", "a", "b"]) ||
        typeof link.id !== "string" || !LINK_ID.test(link.id) ||
        linkIds.has(link.id) ||
        !exactKeys(link.a, ["node", "port"]) ||
        !exactKeys(link.b, ["node", "port"]) ||
        typeof link.a.node !== "string" || typeof link.b.node !== "string" ||
        typeof link.a.port !== "string" || typeof link.b.port !== "string") {
      invalid("invalid_link");
    }

    const a = byId.get(link.a.node);
    const b = byId.get(link.b.node);
    const aPort = a?.ports.find((port) => port.id === link.a.port);
    const bPort = b?.ports.find((port) => port.id === link.b.port);
    const aKey = `${link.a.node}:${link.a.port}`;
    const bKey = `${link.b.node}:${link.b.port}`;
    if (!a || !b || a.id === b.id || !aPort || !bPort ||
        usedPorts.has(aKey) || usedPorts.has(bKey)) {
      invalid("invalid_link");
    }
    if (a.type === "switch" && b.type === "switch" && aPort.vlan !== bPort.vlan) {
      invalid("vlan_mismatch");
    }

    const aRoot = find(a.id);
    const bRoot = find(b.id);
    if (aRoot === bRoot) invalid("topology_loop");
    parent.set(aRoot, bRoot);
    usedPorts.add(aKey);
    usedPorts.add(bKey);
    connectedDevices.add(a.id);
    connectedDevices.add(b.id);
    linkIds.add(link.id);
    links.push({
      id: link.id,
      a: { node: a.id, port: aPort.id },
      b: { node: b.id, port: bPort.id },
    });
  }

  if (links.length !== devices.length - 1 ||
      devices.some((device) => !connectedDevices.has(device.id))) {
    invalid("topology_disconnected");
  }

  const root = find(devices[0].id);
  if (devices.some((device) => find(device.id) !== root)) {
    invalid("topology_disconnected");
  }

  for (const device of devices) {
    if (device.type === "switch") continue;
    for (const port of device.ports) assertAddressing(port);
    if (!device.ports.some((port) => port.ip !== null)) {
      invalid("invalid_addressing");
    }
    if (device.type === "host" && device.gateway !== null &&
        !isValidAddress(device.gateway, { allowNull: true })) {
      invalid("invalid_addressing");
    }
  }

  return { devices, links };
}
