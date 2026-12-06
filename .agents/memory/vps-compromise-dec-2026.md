---
name: IONOS VPS compromise (Dec 2026)
description: Production VPS 74.208.13.243 was root-compromised by a crypto miner; what was found and the temporary workarounds keeping it alive.
---
Production VPS (IONOS, AlmaLinux 9) was root-compromised around 2026-12-02 by a kinsing-like miner.
Found: fake /usr/bin/ps wrapper (real binary at ps.original), chattr/iptables/nft/firewalld deleted,
immutable files in /tmp, javab.service systemd unit running /bin/javab (moved to /root/inidente/evidencia),
D-Bus broken so NetworkManager, logind and systemd-managed nginx cannot start.

Temporary workarounds in place (NOT persistent across reboot unless noted):
- Network via `dhclient eth0` (NetworkManager dead). Lost on reboot.
- nginx started directly with `nginx` (systemd unit fails). Lost on reboot.
- PostgreSQL: postgresql.auto.conf has unix_socket_directories='/run/postgresql' and dynamic_shared_memory_type=mmap (persistent) — avoids locked /tmp lock file and wiped /dev/shm (cause of 58P01 errors).

Second persistence found 2026-12-06: root crontab `* * * * * /bin/.khp` (immutable) re-downloaded the miner (reinstalled Dec 5 03:11 after the first cleanup).
Removed by clearing immutable flags via python3 fcntl ioctl (chattr was deleted). Also removed: empty crontab for "nobody", and two unknown root SSH keys
(`lilith@clonoth`, `root@localhost`; file modified Nov 16, so intrusion may date from mid-November). Download hosts were blackholed in routes and in /etc/hosts.
IONOS firewall (2026-12-06): SSH port 22 restricted to 177.240.0.0/13 (user's Megacable Torreón dynamic IP range); Replit can no longer reach SSH — only the user can.
IONOS rejects overlapping rules: delete the old port rule before adding a restricted one.
When checking for the miner, use /usr/bin/ps.original, not ps.

**Why:** user chose to recover on this VPS instead of rebuilding; server remains untrusted.
**How to apply:** after any reboot, network and nginx must be brought up by hand from the IONOS console; recommend migrating to a clean server and rotating all secrets. Fresh full dump taken 2026-12-04 (pg_dumpall, 18 MB) and copied to the user's Mac.
