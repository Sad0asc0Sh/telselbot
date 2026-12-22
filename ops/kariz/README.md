# Kariz DNS mode

The public IPv4 DNS endpoint listens on TCP/UDP 53 at the entry. The exit sends
requests to the existing DNS-UI loopback listener; never expose it. Do not
enable this mode for DoH/DoT/DoQ or for a raw public resolver. The ingress
cannot attribute bytes observed on the shared exit socket to each subscriber.

1. Keep a fail-closed nftables input chain named `input` in table
   `inet telsel_dns_ingress`. Add a separate `synced4` ipv4_addr set with
   `flags timeout`. Before the port-53 drop rule, return for
   `ip saddr @synced4 meta l4proto { tcp, udp } th dport 53` with an
   appropriate packet-rate limit. Keep this in the boot-time firewall config.
2. Install the script as `/usr/local/sbin/telsel-dns-sync.py` and the two
   units in `/etc/systemd/system/`. Create root-only config
   `/etc/telsel-dns-edge.json` with `worker` (canonical HTTPS origin),
   `ingress` (public IPv4) and `secret_file` (root-readable file with the
   existing PORTAL_EDGE_SECRET; do not print or copy it into shell arguments).
   Do not add the edge lease route to any public reverse proxy allowlist.
3. Under Admin → Panels → DNS panel, use the public ingress IPv4 without a
   port, and enable **Kariz tunnel mode**. This forces current-IP registration
   through the trusted subscription portal. Existing grants made before this
   version need to register again once. Direct DNS panels are unchanged.
4. Run the script with `--check`, then enable/start the timer. A refresh
   replaces the complete synced set atomically about every 10 seconds.
   Disconnecting the sync or disabling the panel/option never leaves a stale
   IP open for more than 30 seconds. Disabling the timer safely expires grants.
5. Test from an IP with an active lease and from a different unregistered
   network, for both UDP and TCP. Expect a change of IP or revocation to take
   effect on the next successful refresh. Do not advertise shared DNS byte
   accounting merely because logical subscription limits gate admission.
