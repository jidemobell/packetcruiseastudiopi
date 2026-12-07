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

This version does **not** create or tear down labs. The reserved slot is queue
state only, not a running lab. Do not expose this service publicly until queue
transitions are connected to a restricted lab provisioner and reliable teardown,
and the Studio frontend submits a Turnstile token.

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

Queue state is memory-only and is cleared when the API restarts. A production
release still needs lab cleanup wired to every expiry, cancellation, and
process-shutdown path. Rate-limit counters are also memory-only and reset on
restart. Defaults are 60 queue API requests per minute and 5 queue-creation
attempts per 15 minutes per client IP.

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

CORS controls which browser origins can read responses; it is not
authentication. Keep the service bound to localhost behind a tunnel or reverse
proxy. Before public guest access, configure Turnstile and trusted proxy
handling, connect queue transitions to reliable lab cleanup, and ensure lab
endpoints accept only server-defined profiles—never user-provided shell
commands, image names, or Containerlab files. Do not expose the Docker socket.
Never put the Turnstile secret in the Studio frontend or Git repository.
