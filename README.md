# Packet Cruise API

The API service is deployed separately from the static Studio frontend. The
frontend remains deployed by Cloudflare Pages from its existing GitHub
repository; this repository is for the VPS-backed API only.

## Current scope

The API currently provides a health endpoint and an in-memory guest FIFO queue.
It reserves one slot, allows up to three waiting tickets, and applies a
30-minute hard limit plus a 10-minute active-idle timeout. Waiting tickets
expire after 10 minutes without an authenticated heartbeat. Queue tickets are
protected by random bearer tokens; only token hashes are retained. The queue
does not store topology data. Queue creation requires a successful Cloudflare
Turnstile verification and is rate-limited per client IP.

The optional rootless lab runner creates two fixed BusyBox hosts on a private
Docker bridge. The bridge provides the switching fabric; the runner publishes
no ports, permits no public egress from the lab network, accepts no user-supplied
images or commands, and applies fixed CPU, memory, process, and filesystem
limits. It does not provide guests with terminal access. The API remains
reservation-only unless `LAB_RUNNER_ENABLED=true` is explicitly configured.
Do not expose this service publicly; lab access, end-to-end testing, and
production cleanup guarantees are not yet complete.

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

- `POST /api/queue`: submit JSON `{ "turnstileToken": "..." }` to create a
  guest ticket. Returns `201` for a reserved slot, `202` for a waiting ticket,
  `403` for an invalid challenge, `429` when rate-limited or the queue is full,
  or `503` if Turnstile is unavailable or not configured.
- `GET /api/queue/:ticketId`: read status with
  `Authorization: Bearer <ticket-token>`.
- `POST /api/queue/:ticketId/heartbeat`: refresh active or waiting inactivity
  time with the same bearer token.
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
- `LAB_RUNNER_ENABLED`: set to `true` only after the separate rootless runner is
  installed and tested. When enabled, API startup first removes stale managed
  labs; active queue reservations provision the fixed profile and cancellation,
  expiry, and shutdown tear it down.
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
authenticates every request with `LAB_RUNNER_TOKEN`. The first profile consists of two headless hosts on an internal Docker bridge, which is
the switching fabric. No ports are published; containers exit after 30 minutes
even if the API is unavailable. The runner uses a pinned amd64 BusyBox image.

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
