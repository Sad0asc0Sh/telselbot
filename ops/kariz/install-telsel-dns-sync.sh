#!/usr/bin/env bash
# Installs only the lease sync beside an existing fail-closed Kariz DNS entry.
set -Eeuo pipefail
umask 077
test "$(id -u)" = 0
test "$#" = 3 || { echo 'Usage: installer WORKER_ORIGIN INGRESS_IPV4 ROOT_ONLY_EDGE_SECRET_FILE'; exit 1; }
cd "$(dirname "$(realpath "$0")")"
worker=$1
ingress=$2
secret=$3
cfg=/etc/telsel-dns-edge.json
guard=/etc/telsel-dns-ingress.nft
script=/usr/local/sbin/telsel-dns-sync.py
svc=/etc/systemd/system/telsel-dns-sync.service
timer=/etc/systemd/system/telsel-dns-sync.timer
test -f "$guard" && test -f "$secret"
test "$(stat -c %u "$secret")" = 0
test "$(stat -c %a "$secret")" = 600 || test "$(stat -c %a "$secret")" = 400
for f in "$cfg" "$script" "$svc" "$timer"; do test ! -e "$f"; done
! nft list set inet telsel_dns_ingress synced4 >/dev/null 2>&1
systemctl is-active --quiet telsel-dns-ingress.service
b=$(mktemp -d /root/telsel-dns-sync-backup.XXXXXX)
cp -a "$guard" "$b/guard.nft"
cat >"$b/add.nft" <<'RULES'
add set inet telsel_dns_ingress synced4 { type ipv4_addr; flags timeout; }
insert rule inet telsel_dns_ingress input ip saddr @synced4 meta l4proto { tcp, udp } th dport 53 limit rate 500/second burst 1000 packets counter return comment "telsel-managed-leases"
RULES
nft -c -f "$b/add.nft"
python3 - "$guard" "$b/next.nft" <<'PY'
import pathlib,sys
src,dst = map(pathlib.Path,sys.argv[1:])
text=src.read_text()
marker='table inet telsel_dns_ingress {'
drop='meta l4proto { tcp, udp } th dport 53 counter drop'
assert text.count(marker)==1 and text.count(drop)==1 and 'synced4' not in text
text=text.replace(marker,marker+'\n set synced4 { type ipv4_addr; flags timeout; }')
text=text.replace(drop,'ip saddr @synced4 meta l4proto { tcp, udp } th dport 53 limit rate 500/second burst 1000 packets counter return comment "telsel-managed-leases"\n  '+drop)
dst.write_text(text)
PY
rollback() {
  trap - ERR
  systemctl disable --now telsel-dns-sync.timer 2>/dev/null || true
  systemctl stop telsel-dns-sync.service 2>/dev/null || true
  if nft list set inet telsel_dns_ingress synced4 >/dev/null 2>&1; then
    nft flush set inet telsel_dns_ingress synced4 || true
    local hn
    hn=$(nft -a list chain inet telsel_dns_ingress input | awk '/telsel-managed-leases/ {print $NF}')
    if [[ "$hn" =~ ^[0-9]+$ ]]; then nft delete rule inet telsel_dns_ingress input handle "$hn" || true; fi
    nft delete set inet telsel_dns_ingress synced4 || true
  fi
  cp -a "$b/guard.nft" "$guard"
  rm -f -- "$cfg" "$script" "$svc" "$timer"
  systemctl daemon-reload
}
trap 'rollback; exit 1' ERR
nft -f "$b/add.nft"
install -m 0644 "$b/next.nft" "$guard"
install -m 0755 sync-dns-leases.py "$script"
install -m 0644 telsel-dns-sync.service "$svc"
install -m 0644 telsel-dns-sync.timer "$timer"
python3 - "$cfg" "$worker" "$ingress" "$secret" <<'PY'
import json,sys
with open(sys.argv[1],'x') as output:
    json.dump(dict(worker=sys.argv[2],ingress=sys.argv[3],secret_file=sys.argv[4]),output)
PY
systemctl daemon-reload
/usr/bin/python3 -I "$script" --check
systemctl start telsel-dns-sync.service
systemctl enable --now telsel-dns-sync.timer
systemctl is-active --quiet telsel-dns-sync.timer
trap - ERR
echo "DNS sync installed and authenticated; existing pilot entries untouched."
