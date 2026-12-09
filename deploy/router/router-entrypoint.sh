#!/bin/sh
# /etc/frr is an empty tmpfs, so the daemon set is written here rather than
# relying on the Debian default. Only zebra and ospfd are enabled.
set -eu

mkdir -p /run/frr /var/log/frr /etc/frr
cat > /etc/frr/daemons <<'DAEMONS'
zebra=yes
bgpd=no
ospfd=yes
ospf6d=no
ripd=no
ripngd=no
isisd=no
pimd=no
ldpd=no
nhrpd=no
eigrpd=no
babeld=no
sharpd=no
pbrd=no
bfdd=no
fabricd=no
vrrpd=no
pathd=no

vtysh_enable=yes
zebra_options="  -A 127.0.0.1 -s 90000000"
ospfd_options="  -A 127.0.0.1"
DAEMONS

if [ ! -e /etc/frr/frr.conf ]; then
  printf 'frr defaults traditional\nline vty\n!\n' > /etc/frr/frr.conf
fi

/usr/lib/frr/frrinit.sh start

exec sleep 1800
