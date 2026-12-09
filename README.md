# Packet Cruise API

The API service is deployed separately from the static Studio frontend. The
frontend remains deployed by Cloudflare Pages from its existing GitHub
repository; this repository is for the VPS-backed API only.

## Current scope

The API provides a health endpoint and an in-memory guest FIFO queue. It
reserves one slot, allows up to three waiting tickets, and applies a 30-minute
hard limit plus a 10-minute active-idle timeout. Waiting tickets expire after
10 minutes without an authenticated heartbeat. Queue tickets are protected by
random bearer tokens; only token hashes are retained. Queue creation requires
a successful Cloudflare Turnstile verification and is rate-limited per client
IP.

An active ticket deploys its validated canvas snapshot: headless Debian hosts,
Open vSwitch switches, and FRRouting routers, with one private internal Docker
network per cable. The canvas address plan is applied inside the lab, so hosts
get their predicted address and default gateway and routers get their interface
addresses plus OSPF in area 0. Live topologies are limited to 6 hosts, 4
switches, 3 routers, 7 cables, and 8 devices; every device must be connected,
the graph must be loop-free, and switch-to-switch cable VLANs must match.
Addresses must sit in the private 10/8 plan with a usable host octet, a switch
port may never hold an address, and a host or router without any address is
refused rather than deployed inert.

L3 switches, SR Linux, user images, arbitrary commands, and published ports are
not supported. Every device receives `NET_ADMIN` and `NET_RAW` because each one
configures interfaces inside its own network namespace; all other capabilities
stay dropped, the root filesystem is read-only, and no container uses host
networking or the Docker socket. Lab containers run as container root because
Docker grants effective capabilities only to the initial user; under rootless
Docker that maps to an unprivileged host UID, so nothing runs as host root. Resource and filesystem
limits are fixed. OVS requires the host kernel's OVS datapath to be available to
the rootless runner; provisioning fails closed if any device does not become
ready. The lab API does not expose a general terminal.

## Run locally

Requires Node.js 18 or newer. No npm dependencies are required.

```sh
npm test
npm start
```

By default the service listens on `127.0.0.1:8787`, so it is not exposed to the
public network. Check it with:

```sh
curl http://127.0.0.1:8787/api/health
```

The response is a minimal status object:

```json
{"ok":true,"service":"packetcruise-api"}
```

## Queue API

- `POST /api/queue`: submit JSON
  `{ "turnstileToken": "...", "topology": ... }` to create a guest ticket and
  deploy its bounded topology. Returns `201` for a provisioned lab, `202` for
  a waiting ticket, `403` for an invalid challenge, `429` when rate-limited or
  the queue is full, or `503` if verification or lab provisioning is
  unavailable.
- `GET /api/queue/:ticketId`: read status with
  `Authorization: Bearer <ticket-token>`.
- `POST /api/queue/:ticketId/heartbeat`: refresh active or waiting inactivity
  time with the same bearer token.
- `POST /api/queue/:ticketId/console`: submit
  `{ "deviceId": "d3", "command": "mac-table" }` to the active lab. Commands are
  a fixed read-only allow-list bound to the device type:

  | device | commands |
  | --- | --- |
  | switch | `show`, `ports`, `mac-table`, `flows` (OVS) |
  | router | `ip-route`, `ip-interface`, `ospf-neighbors`, `running-config` (FRR `vtysh`) |

  Hosts have no console. A command aimed at the wrong device type is rejected
  with `400`, and the device must belong to that ticket's topology.
- `DELETE /api/queue/:ticketId`: cancel a waiting ticket or release a reserved
  slot with the same bearer token.

Queue state is memory-only and is cleared when the API restarts. When the
rootless runner is enabled, active-ticket transitions, expiry, cancellation,
and graceful API shutdown trigger lab cleanup; API startup also removes stale
managed resources. These paths still require VPS runtime testing before public
access. Rate-limit counters are also memory-only and reset on restart. Defaults
are 60 queue API requests per minute and 5 queue-creation attempts per 15
minutes per client IP.

## Configuration

- `HOST`: bind address; defaults to `127.0.0.1`.
- `PORT`: listen port; defaults to `8787`.
- `ALLOWED_ORIGINS`: comma-separated exact browser origins. Defaults to the
  local Studio and the deployed Pages site.
- `TURNSTILE_SECRET_KEY`: server-only Cloudflare Turnstile secret. Queue creation
  fails closed with `503` when this is missing or verification is unavailable.
- `TURNSTILE_HOSTNAMES`: comma-separated allowed challenge hostnames; defaults
  to `packetcruisestudio.pages.dev`. The widget must use the `queue_join` action.
- `TRUST_CLOUDFLARE_PROXY`: set to `true` only when requests can reach the API
  exclusively through the trusted Cloudflare Tunnel. In that mode, rate limits
  use Cloudflare's `CF-Connecting-IP`; otherwise the socket peer IP is used.
- `LAB_RUNNER_ENABLED`: set to `true` only after the separate rootless runner,
  all three images, and the host-kernel OVS datapath have been verified. When enabled, API
  startup first removes stale managed labs; active tickets deploy their
  validated topology and cancellation, expiry, and shutdown tear it down.
- `LAB_RUNNER_URL`: loopback runner URL; defaults to `http://127.0.0.1:8788`.
- `LAB_RUNNER_TOKEN`: shared runner credential (minimum 32 bytes). Keep it in
  root-owned environment files only; never commit or log it.

CORS controls which browser origins can read responses; it is not
authentication. Keep the service bound to localhost behind a tunnel or reverse
proxy. Before public guest access, configure Turnstile and trusted proxy
handling, connect queue transitions to reliable lab cleanup, and ensure lab
endpoints accept only server-defined profiles—never user-provided shell
commands, image names, or Containerlab files. Do not expose the Docker socket.
Never put the Turnstile secret in the Studio frontend or Git repository.

## Rootless lab runner (staged, private only)

The runner is a separate process under `packetcruise-lab`; the API process never
receives access to the Docker socket. It binds only to `127.0.0.1:8788` and
authenticates every request with `LAB_RUNNER_TOKEN`. It uses three images, all
built from Dockerfiles in this repository and never user-supplied:

| image | device |
| --- | --- |
| `packetcruise-host:1` | headless host (`iproute2`, `iputils-ping`) |
| `packetcruise-frr:1` | FRRouting router (`zebra` + `ospfd`) |
| `packetcruise-ovs:3.1.0` | Open vSwitch switch |

OVS uses the host kernel datapath; do not enable live provisioning unless the
actual rootless runner can create and inspect an OVS bridge. No ports are
published; containers exit after 30 minutes even if the API is unavailable.

Before enabling it on a server:

1. Install a read-only checkout of this API at `/opt/packetcruise-api`, readable
   by `packetcruise-lab`. Keep the API's existing checkout separate.
2. As `packetcruise-lab`, set `DOCKER_HOST=unix:///run/user/1002/docker.sock`
   and pull the fixed image:

   ```sh
   DOCKER_HOST=unix:///run/user/1002/docker.sock \
     /home/packetcruise-lab/bin/docker pull \
     busybox@sha256:b7f3d86d6e84fc17718c48bcde1450807faa2d56704205c697b4bd5df7b9e29f
   ```

   Build the three fixed images from the reviewed repository Dockerfiles:

   ```sh
   for image in host router ovs; do
     DOCKER_HOST=unix:///run/user/1002/docker.sock \
       /home/packetcruise-lab/bin/docker build \
       -t "packetcruise-$image:$( [ "$image" = ovs ] && echo 3.1.0 || echo 1 )" \
       /opt/packetcruise-api/deploy/$image
   done
   ```

   Before enabling the API, verify under the rootless daemon that the OVS image
   can start `ovs-vswitchd`, create a bridge, and add an isolated test port, and
   that the FRR image answers `vtysh -c 'show version'`. The host kernel must
   provide the OVS datapath; do not switch to privileged or host-network
   containers if that check fails.

3. Generate one random runner token of at least 32 bytes. Store the same token
   as `LAB_RUNNER_TOKEN` in `/etc/packetcruise-api.env` and
   `/etc/packetcruise-lab-runner.env`; keep both files root-owned and mode 600.
   The runner environment file must contain only the runner token.
4. Install `deploy/packetcruise-lab-runner.service` as a system service and
   start it. The unit runs as `packetcruise-lab`, connects only to its rootless
   Docker socket, and applies systemd hardening.
5. Only after the runner is active and tested, add `LAB_RUNNER_ENABLED=true`
   and `LAB_RUNNER_URL=http://127.0.0.1:8788` to the API environment, then
   restart the API. Do not configure a Tunnel or public DNS route as part of
   this staged test.

If provisioning fails, the API fails the reservation closed. API startup
removes stale runner-managed resources because queue state is in-memory. Runner
operations are fixed to create, destroy, or clean up resources labeled by this
service; they cannot accept arbitrary Docker arguments.
