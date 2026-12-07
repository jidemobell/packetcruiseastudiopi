# Packet Cruise API

The API service is deployed separately from the static Studio frontend. The
frontend remains deployed by Cloudflare Pages from its existing GitHub
repository; this repository is for the VPS-backed API only.

## Current scope

The API currently provides a health endpoint and an in-memory guest FIFO queue.
It reserves one slot, allows up to three waiting tickets, and applies a
30-minute hard limit plus a 10-minute active-idle timeout. Queue tickets are
protected by random bearer tokens; only token hashes are retained. The queue
does not store topology data.

This version does **not** create or tear down labs. The reserved slot is queue
state only, not a running lab. Do not expose this service publicly until queue
transitions are connected to a restricted lab provisioner and reliable teardown.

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

- `POST /api/queue`: create a guest ticket; returns `201` for a reserved slot,
  `202` for a waiting ticket, or `429` when the queue is full.
- `GET /api/queue/:ticketId`: read status with
  `Authorization: Bearer <ticket-token>`.
- `POST /api/queue/:ticketId/heartbeat`: refresh active idle time with the same
  bearer token.
- `DELETE /api/queue/:ticketId`: cancel a waiting ticket or release a reserved
  slot with the same bearer token.

Queue state is memory-only and is cleared when the API restarts. A production
release still needs abuse controls and lab cleanup wired to every expiry,
cancellation, and process-shutdown path.

## Configuration

- `HOST`: bind address; defaults to `127.0.0.1`.
- `PORT`: listen port; defaults to `8787`.
- `ALLOWED_ORIGINS`: comma-separated exact browser origins. Defaults to the
  local Studio and the deployed Pages site.

CORS controls which browser origins can read responses; it is not
authentication. Keep the service bound to localhost behind a tunnel or reverse
proxy. Before public guest access, add abuse controls and ensure lab endpoints
accept only server-defined profiles—never user-provided shell commands, image
names, or Containerlab files. Do not expose the Docker socket.
