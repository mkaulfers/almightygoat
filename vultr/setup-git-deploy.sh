#!/usr/bin/env bash
# One-time setup for git push-to-deploy on a Vultr server. Run on your computer:
#   vultr/setup-git-deploy.sh [SERVER_IP]
# With a domain that points at the server, set SITE_URL:
#   SITE_URL=https://game.example.com vultr/setup-git-deploy.sh SERVER_IP
#
# On the server (SSH as root with $SSH_KEY, default ~/.ssh/vultr_debian) it:
#   - creates the bare repo /srv/git/almighty-game.git (owned by deploy)
#   - installs the post-receive hook from vultr/post-receive.sh
#   - creates /srv/almighty-game/.env from your local .env plus APP_ORIGIN and
#     VITE_SITE_URL, or updates those two lines in an existing .env and rebuilds
#   - writes /etc/caddy/Caddyfile and reloads Caddy (HTTPS -> 127.0.0.1:3000)
# On your computer it adds or updates the git remote `vultr` for this server.
# Safe to run again. Run vultr/setup-debian-docker.sh on the server first.
set -euo pipefail

HOST="${1:-95.179.178.176}"
KEY="${SSH_KEY:-$HOME/.ssh/vultr_debian}"
SITE="${SITE_URL:-https://$HOST}"
APP_DIR="/srv/almighty-game"
BARE_DIR="/srv/git/almighty-game.git"
REMOTE_NAME="${REMOTE_NAME:-vultr}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$HERE")"
SSH=(ssh -i "$KEY" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)

case "$SITE" in
  https://*) ;;
  *) echo "SITE_URL must start with https:// (the app refuses writes from plain http on a public host)" >&2; exit 1 ;;
esac
SITE="${SITE%/}"
SITE_HOST="${SITE#https://}"
SITE_HOST="${SITE_HOST%%/*}"

if [[ "$SITE_HOST" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  # Public IP: Let's Encrypt gives a short-lived certificate (needs the shortlived profile).
  CADDY_SITE="https://$SITE_HOST {
	tls {
		issuer acme {
			profile shortlived
		}
	}
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000
}"
else
  # Domain name: Caddy gets a normal Let's Encrypt certificate automatically.
  CADDY_SITE="$SITE_HOST {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000
}"
fi

# Build the server .env from the local .env (only the variables the server needs).
if [ ! -f "$ROOT_DIR/.env" ]; then
  echo "Missing $ROOT_DIR/.env. Copy .env.example to .env first." >&2
  exit 1
fi
ENV_CONTENT="$(
  set -a
  # shellcheck disable=SC1091
  . "$ROOT_DIR/.env"
  set +a
  echo "APP_ORIGIN=$SITE"
  echo "VITE_SITE_URL=$SITE/"
  echo "VITE_GAME_ID=${VITE_GAME_ID:-minicraft-skyward}"
  echo "VITE_GAME_VERSION=${VITE_GAME_VERSION:-1.0.0}"
  echo "VITE_DISCORD_CLIENT_ID=${VITE_DISCORD_CLIENT_ID:-}"
  echo "DISCORD_CLIENT_ID=${VITE_DISCORD_CLIENT_ID:-}"
  echo "DISCORD_CLIENT_SECRET=${DISCORD_CLIENT_SECRET:-}"
)"
ENV_B64="$(printf '%s\n' "$ENV_CONTENT" | base64 | tr -d '\n')"
HOOK_B64="$(base64 < "$HERE/post-receive.sh" | tr -d '\n')"
CADDY_B64="$(printf '%s\n' "$CADDY_SITE" | base64 | tr -d '\n')"

echo "==> Setting up git deploy on $HOST ($SITE)"
"${SSH[@]}" "root@$HOST" "bash -s" <<REMOTE
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
command -v git >/dev/null || { apt-get update -y >/dev/null && apt-get install -y git >/dev/null; }
command -v curl >/dev/null || { apt-get update -y >/dev/null && apt-get install -y curl >/dev/null; }
command -v docker >/dev/null || { echo "Docker is not installed. Run vultr/setup-debian-docker.sh on the server first."; exit 1; }
command -v caddy >/dev/null || { echo "Caddy is not installed. Run vultr/setup-debian-docker.sh on the server first."; exit 1; }
id deploy >/dev/null
install -d -o deploy -g deploy -m 755 /srv/git "$APP_DIR"

# Bare repo + hook
if [ ! -d "$BARE_DIR" ]; then
  runuser -u deploy -- git init --bare -b main "$BARE_DIR" >/dev/null
fi
echo '$HOOK_B64' | base64 -d > "$BARE_DIR/hooks/post-receive"
chown deploy:deploy "$BARE_DIR/hooks/post-receive"
chmod 755 "$BARE_DIR/hooks/post-receive"

# Server .env: create it, or keep it and only update the two site lines.
ENV_CHANGED=0
if [ ! -f "$APP_DIR/.env" ]; then
  echo '$ENV_B64' | base64 -d > "$APP_DIR/.env"
  chown deploy:deploy "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  ENV_CHANGED=1
  echo "    wrote $APP_DIR/.env"
else
  BEFORE="\$(sha256sum "$APP_DIR/.env" | cut -d' ' -f1)"
  sed -i -E "s|^APP_ORIGIN=.*|APP_ORIGIN=$SITE|; s|^VITE_SITE_URL=.*|VITE_SITE_URL=$SITE/|" "$APP_DIR/.env"
  grep -q '^APP_ORIGIN=' "$APP_DIR/.env" || echo "APP_ORIGIN=$SITE" >> "$APP_DIR/.env"
  grep -q '^VITE_SITE_URL=' "$APP_DIR/.env" || echo "VITE_SITE_URL=$SITE/" >> "$APP_DIR/.env"
  chown deploy:deploy "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  AFTER="\$(sha256sum "$APP_DIR/.env" | cut -d' ' -f1)"
  if [ "\$BEFORE" != "\$AFTER" ]; then
    ENV_CHANGED=1
    echo "    updated APP_ORIGIN and VITE_SITE_URL in $APP_DIR/.env"
  else
    echo "    $APP_DIR/.env unchanged"
  fi
fi

# Caddy reverse proxy
echo '$CADDY_B64' | base64 -d > /etc/caddy/Caddyfile
caddy fmt --overwrite /etc/caddy/Caddyfile >/dev/null
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1
systemctl enable --quiet caddy 2>/dev/null || true
systemctl reload caddy 2>/dev/null || systemctl restart caddy

# A site change alters runtime env and the client bundle, so rebuild if already deployed.
if [ "\$ENV_CHANGED" = 1 ] && [ -f "$APP_DIR/compose.yaml" ]; then
  echo "    rebuilding the app with the new site settings"
  runuser -u deploy -- bash -c "cd '$APP_DIR' && docker compose up -d --build --remove-orphans"
fi
echo "    caddy serves $SITE_HOST -> 127.0.0.1:3000"
REMOTE

cd "$ROOT_DIR"
if [ ! -d .git ]; then
  git init -b main >/dev/null
fi
# The remote uses ssh://deploy@HOST/..., so give git this server's key.
git config core.sshCommand "ssh -i '$KEY' -o IdentitiesOnly=yes"
URL="ssh://deploy@$HOST$BARE_DIR"
if OLD_URL="$(git remote get-url "$REMOTE_NAME" 2>/dev/null)"; then
  if [ "$OLD_URL" = "$URL" ]; then
    echo "==> Git remote '$REMOTE_NAME' already points to $URL"
  else
    git remote set-url "$REMOTE_NAME" "$URL"
    echo "==> Updated git remote '$REMOTE_NAME' -> $URL"
  fi
else
  git remote add "$REMOTE_NAME" "$URL"
  echo "==> Added git remote '$REMOTE_NAME' -> $URL"
fi

echo "==> Done. Commit and deploy with:  git push $REMOTE_NAME main"
