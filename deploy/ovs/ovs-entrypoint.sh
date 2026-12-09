#!/bin/sh
set -eu

mkdir -p /run/openvswitch /etc/openvswitch /var/lib/openvswitch /var/log/openvswitch
/usr/share/openvswitch/scripts/ovs-ctl start --system-id=random
ovs-vsctl --timeout=10 show
exec sleep 1800
