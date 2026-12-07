#!/usr/bin/env bash
set -Eeuo pipefail
ROLE=${1:?worker|gpu}
# shellcheck disable=SC1091
. /etc/lab/lab.env
uid() { id -u "$1"; }
IMDS4=169.254.169.254
IMDS6=fd00:ec2::254

if [ "$ROLE" = worker ]; then
  admin_uids="0, $(uid lab-control)"
  if [ "${LAB_ACCESS_MODE:-}" = public ] && id -u caddy >/dev/null 2>&1; then admin_uids="$admin_uids, $(uid caddy)"; fi
  blocked=$(grep -v '^[[:space:]]*#' /opt/lab/current/worker/sandbox/policy/blocked-cidrs.txt | awk 'NF { print $1 }')
  v4=$(printf '%s\n' "$blocked" | grep -v : | paste -sd, -)
  v6=$(printf '%s\n' "$blocked" | grep : | paste -sd, -)
  # "table; delete table; table { ... }" replaces the whole table on every run and still works on the first one.
  nft -f - <<NFT
table inet lab
delete table inet lab
table inet lab {
  set blocked4 { type ipv4_addr; flags interval; elements = { $v4 } }
  set blocked6 { type ipv6_addr; flags interval; elements = { $v6 } }

  chain output {
    type filter hook output priority filter; policy accept;

    # IMDSv2 alone does not stop a local process from fetching the instance role's credentials: limit it by user.
    ip daddr $IMDS4 meta skuid != { 0, $(uid lab-control) } counter reject
    ip6 daddr $IMDS6 meta skuid != { 0, $(uid lab-control) } counter reject

    # 8080 is the admin API. uid 0 is tailscaled's Serve proxy (vpn) or the SSM agent's port-forward; public access adds Caddy.
    oifname "lo" tcp dport 8080 meta skuid != { $admin_uids } counter reject with tcp reset

    ip daddr $LAB_GPU_PRIVATE_IP meta skuid != { 0, $(uid lab-control), $(uid lab-gateway) } counter reject

    # 8787 is the inference gateway, 8888 local search.
    meta skuid $(uid lab-agent) oifname "lo" tcp dport { 8787, 8888 } accept
    meta skuid $(uid lab-agent) oifname "lo" counter reject
    meta skuid $(uid lab-agent) ip daddr @blocked4 counter reject
    meta skuid $(uid lab-agent) ip6 daddr @blocked6 counter reject
  }

  chain input {
    type filter hook input priority filter; policy accept;
    iifname "lab-sbx0" tcp dport { 8787, 8888 } accept
    iifname "lab-sbx0" counter drop
  }

  chain forward {
    type filter hook forward priority filter; policy accept;
    iifname "lab-sbx0" ip daddr @blocked4 counter drop
    iifname "lab-sbx0" ip6 daddr @blocked6 counter drop
  }
}
NFT
else
  nft -f - <<NFT
table inet lab
delete table inet lab
table inet lab {
  chain output {
    type filter hook output priority filter; policy accept;
    ip daddr $IMDS4 meta skuid != 0 counter reject
    ip6 daddr $IMDS6 meta skuid != 0 counter reject
  }

  chain input {
    type filter hook input priority filter; policy accept;
    # 8000, 8080 and 30000 are the engines' ports.
    tcp dport $LAB_GPU_API_PORT ip saddr != $LAB_WORKER_PRIVATE_IP counter drop
    iifname != "lo" tcp dport { 8000, 8080, 30000 } counter drop
  }

  chain forward {
    type filter hook forward priority filter; policy accept;
    iifname "lab-engine0" ct state established,related accept
    iifname "lab-engine0" counter drop
  }
}
NFT
fi
nft list table inet lab >/etc/nftables.d-lab.conf 2>/dev/null || true
echo "[configure-firewall] $ROLE rules applied"
