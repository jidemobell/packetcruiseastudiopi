// Single source of truth for the live console. The API validates against this
// map and the runner executes only the argv it defines, so a command name can
// never turn into an arbitrary process invocation.
export const CONSOLE_COMMANDS = Object.freeze({
  // Layer 2 switch (Open vSwitch)
  show: Object.freeze({ device: "switch", argv: Object.freeze(["ovs-vsctl", "--timeout=10", "show"]) }),
  ports: Object.freeze({ device: "switch", argv: Object.freeze(["ovs-vsctl", "--timeout=10", "list-ports", "br0"]) }),
  "mac-table": Object.freeze({ device: "switch", argv: Object.freeze(["ovs-appctl", "fdb/show", "br0"]) }),
  flows: Object.freeze({ device: "switch", argv: Object.freeze(["ovs-ofctl", "dump-flows", "br0"]) }),

  // Layer 3 router (FRRouting)
  "ip-route": Object.freeze({ device: "router", argv: Object.freeze(["vtysh", "-c", "show ip route"]) }),
  "ip-interface": Object.freeze({ device: "router", argv: Object.freeze(["vtysh", "-c", "show interface brief"]) }),
  "ospf-neighbors": Object.freeze({ device: "router", argv: Object.freeze(["vtysh", "-c", "show ip ospf neighbor"]) }),
  "running-config": Object.freeze({ device: "router", argv: Object.freeze(["vtysh", "-c", "show running-config"]) }),
});

export const CONSOLE_COMMAND_NAMES = Object.freeze(Object.keys(CONSOLE_COMMANDS));

export function isConsoleCommandFor(deviceType, command) {
  const entry = CONSOLE_COMMANDS[command];
  return Boolean(entry) && entry.device === deviceType;
}

export function consoleCommandsFor(deviceType) {
  return CONSOLE_COMMAND_NAMES.filter((name) => CONSOLE_COMMANDS[name].device === deviceType);
}
