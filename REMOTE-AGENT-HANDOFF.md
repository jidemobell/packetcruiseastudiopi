# Packet Cruise VPS Handoff

Read this note before making changes. Status recorded 2026-12-08 at approximately 10:40 UTC. It contains no credentials.

## Project and access

- API checkout on the VPS: `/home/jide/packetcruise-api`
- Current VPS: `jide@45.32.210.20`
- `136.244.95.227` is an older, separate server. Earlier history shows direct SSH from the Mac to that host; it was not evidence of a VS Code or Cloudflare tunnel.
- The current VS Code remote window identifies its connection as `SSH: 45.32.210.20`. A prior non-interactive SSH attempt from the agent environment was rejected; that does not invalidate the user's separate local SSH-key access.
- Do not request or print private keys, passwords, `.env` files, or runner tokens. Do not reuse the GitHub deploy key for VPS login.
- Use VS Code Remote - SSH only after a key authorized for the current VPS is available to the local SSH client. Verify any first-connection host-key fingerprint through a trusted channel.

## API and lab runner status

- API is healthy and listens on loopback at `127.0.0.1:8787`.
- Rootless lab runner is active and listens on loopback at `127.0.0.1:8788`, under the dedicated `packetcruise-lab` account.
- Runner authentication is verified: an authenticated preflight returned HTTP 404, resolving the earlier HTTP 401.
- `LAB_RUNNER_ENABLED` remains off.
- The runner uses a fixed two-host BusyBox profile; arbitrary images/commands and published ports are not allowed.
- VPS inspection confirmed both test hosts had 128 MiB memory, 0.25 CPU, 64 PIDs, read-only root filesystems, and no published ports. The bridge reported `Internal=true`.
- An in-container outbound HTTP check returned `EGRESS_BLOCKED`.
- `npm test` passes: 37/37 tests.

## Test cleanup

- Test ticket: `00000000-0000-4000-8000-000000000001`
- Cleanup is confirmed: targeted runner DELETE returned `200 {"ok":true}` on two consecutive passes, and no lab container processes remain.

## Safety and next steps

- Keep the API private and loopback-bound. No tunnel or public listener was added. Do not configure a public Cloudflare Tunnel or DNS route as part of this test.
- Before public exposure, confirm Turnstile secret rotation and validation; never read or reveal the local `.env`.
- The next decision point is a controlled API lifecycle test; it requires explicit approval. Do not enable the runner or expose the API. No code change is needed unless the approved test reveals a defect.
- Preserve this conversation if opening a separate remote VS Code window; a new chat may not inherit its history.
