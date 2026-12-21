#!/usr/bin/env python3
"""Replace only the nftables synced4 set with short-lived, authorized leases."""
import argparse
import ipaddress
import json
import math
import re
import subprocess
import time
import urllib.parse
from pathlib import Path


def public_ipv4(raw):
    ip = ipaddress.IPv4Address(raw)
    if str(ip) != raw or not ip.is_global or ip.is_multicast or ip.is_reserved:
        raise ValueError("not a public IPv4")
    return str(ip)


def batch(payload, ingress, now):
    if (payload.get("version") != 1 or payload.get("ingress") != ingress
            or type(payload.get("issued_at")) is not int
            or not now - 15000 <= payload["issued_at"] <= now + 5000):
        raise ValueError("invalid or stale lease snapshot")
    leases = payload.get("leases")
    if not isinstance(leases, list) or len(leases) > 10000:
        raise ValueError("invalid lease list")
    elements = {}
    for row in leases:
        ip = public_ipv4(row["ip"])
        end = row["until"]
        if type(end) is not int or end > payload["issued_at"] + 30000:
            raise ValueError("invalid lease expiry")
        seconds = min(30, math.floor((end - now) / 1000))
        if seconds > 0:
            elements[ip] = max(seconds, elements.get(ip, 0))
    base = "inet telsel_dns_ingress synced4"
    lines = [f"flush set {base}"]
    if elements:
        blocks = [f"{ip} timeout {seconds}s" for ip, seconds in sorted(elements.items())]
        for idx in range(0, len(blocks), 256):
            lines.append(f"add element {base} {{ " + ", ".join(blocks[idx:idx + 256]) + " }")
    return "\n".join(lines) + "\n", len(elements)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="/etc/telsel-dns-edge.json")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        config = json.loads(Path(args.config).read_text())
        ingress = public_ipv4(config["ingress"])
        origin = urllib.parse.urlsplit(config["worker"])
        if (origin.scheme != "https" or not origin.hostname or origin.username
                or origin.password or origin.path not in ("", "/") or origin.query or origin.fragment):
            raise ValueError("bad Worker HTTPS origin")
        secret = Path(config["secret_file"]).read_text().strip()
        if not re.fullmatch(r"[a-f0-9]{64}", secret):
            raise ValueError("invalid edge secret")
        url = "https://" + origin.netloc + "/api/edge/dns-leases?" + urllib.parse.urlencode({"ingress": ingress})
        # Use the system curl client with normal TLS verification. Store the
        # header on stdin, not in the URL, environment or process arguments.
        response = subprocess.run(
            ["/usr/bin/curl", "-q", "--silent", "--show-error", "--fail",
             "--max-time", "6", "--proto", "=https", "--max-filesize", "1048576",
             "--config", "-", "--write-out", "\n%{content_type}", "--", url],
            input=f'header = "X-Telsel-Edge-Key: {secret}"\nheader = "Accept: application/json"\nheader = "Cache-Control: no-cache"\n'.encode(),
            capture_output=True, timeout=7, check=True,
        )
        body, _, mime = response.stdout.rpartition(b"\n")
        if mime.split(b";", 1)[0].strip() != b"application/json" or len(body) > 1048576:
            raise ValueError("invalid response type or size")
        commands, n = batch(json.loads(body), ingress, int(time.time() * 1000))
        subprocess.run(["/usr/sbin/nft", *(["--check"] if args.check else []), "-f", "-"],
                       input=commands, text=True, capture_output=True, timeout=4, check=True)
        if args.check:
            print(f"Authenticated snapshot and nftables batch valid ({n} current leases)")
    except Exception as exc:
        print(f"DNS edge refresh failed ({type(exc).__name__}); previous leases expire automatically.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
