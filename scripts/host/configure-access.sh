#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/common.sh"
# shellcheck disable=SC1091
. /etc/lab/lab.env

stop_public_proxy() {
  if command -v caddy >/dev/null 2>&1; then systemctl disable --now caddy.service >/dev/null 2>&1 || true; fi
}

leave_tailnet() {
  if command -v tailscale >/dev/null 2>&1; then
    tailscale serve reset >/dev/null 2>&1 || true
    tailscale down >/dev/null 2>&1 || true
  fi
}

case "${LAB_ACCESS_MODE:-}" in
  private)
    log "access: private (nothing is published; reach the dashboard through a port-forward)"
    stop_public_proxy
    leave_tailnet
    ;;

  public)
    [ -n "${LAB_DASHBOARD_DOMAIN:-}" ] || fail "access mode is public but no dashboard domain is configured"
    log "access: public HTTPS at $LAB_DASHBOARD_DOMAIN"
    leave_tailnet
    command -v caddy >/dev/null 2>&1 || apt_install caddy
    install -d -m 0755 /etc/systemd/system/caddy.service.d
    install -m 0644 "$RELEASE/worker/services/caddy-lab.conf" /etc/systemd/system/caddy.service.d/lab.conf
    install -m 0644 "$RELEASE/worker/services/Caddyfile" /etc/caddy/Caddyfile
    systemctl daemon-reload
    systemctl enable caddy.service >/dev/null
    # The admin endpoint is off (see the Caddyfile), so `systemctl reload` cannot work: restart instead.
    systemctl restart caddy.service
    ;;

  vpn)
    log "access: Tailscale (signed apt repository)"
    stop_public_proxy
    if ! command -v tailscale >/dev/null 2>&1; then
      curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg
      echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu noble main" >/etc/apt/sources.list.d/tailscale.list
      apt_install tailscale
    fi
    systemctl enable --now tailscaled.service >/dev/null
    # Right after boot the daemon is still connecting; only a node that stays logged out is enrolled again.
    if ! retry 10 3 tailscale status >/dev/null 2>&1; then
      install_secret worker/tailscale-auth-key /run/lab-tailscale-key root:root 0400 required
      tailscale up --auth-key "file:/run/lab-tailscale-key" --hostname "$LAB_TAILNET_HOSTNAME" --ssh=false
      shred -u /run/lab-tailscale-key 2>/dev/null || rm -f /run/lab-tailscale-key
    fi
    # Serve is tailnet-only; resetting Funnel makes sure the dashboard is never published to the internet.
    tailscale serve --bg --https=443 http://127.0.0.1:8080
    tailscale funnel reset >/dev/null 2>&1 || true
    ;;

  *) fail "unknown access mode '${LAB_ACCESS_MODE:-}' (expected private, public or vpn)" ;;
esac
