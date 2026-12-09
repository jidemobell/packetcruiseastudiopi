# Layer 3 lab router: FRRouting, driven only through the allow-listed console.
FROM debian:bookworm-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      frr \
      iproute2 \
      iputils-ping \
    && rm -rf /var/lib/apt/lists/*

COPY router-entrypoint.sh /usr/local/sbin/packetcruise-router-entrypoint
RUN chmod 0555 /usr/local/sbin/packetcruise-router-entrypoint

ENTRYPOINT ["/usr/local/sbin/packetcruise-router-entrypoint"]
