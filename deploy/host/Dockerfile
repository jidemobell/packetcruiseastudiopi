# Headless lab host: just enough to hold an address and route.
FROM debian:bookworm-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      iproute2 \
      iputils-ping \
    && rm -rf /var/lib/apt/lists/*

COPY host-entrypoint.sh /usr/local/sbin/packetcruise-host-entrypoint
RUN chmod 0555 /usr/local/sbin/packetcruise-host-entrypoint

ENTRYPOINT ["/usr/local/sbin/packetcruise-host-entrypoint"]
