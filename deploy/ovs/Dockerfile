# The base image and the Open vSwitch package are both pinned so the lab switch
# is reproducible. If the pin stops resolving (Debian security upload), update
# both digests deliberately and re-verify the runner before redeploying.
FROM debian:bookworm-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      iproute2 \
      openvswitch-switch=3.1.0-2+deb12u1 \
    && rm -rf /var/lib/apt/lists/*

COPY ovs-entrypoint.sh /usr/local/sbin/packetcruise-ovs-entrypoint
RUN chmod 0555 /usr/local/sbin/packetcruise-ovs-entrypoint

ENTRYPOINT ["/usr/local/sbin/packetcruise-ovs-entrypoint"]
