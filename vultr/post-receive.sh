#!/usr/bin/env bash
# Git post-receive hook for the bare repo on the Vultr server.
# A push to `main` checks the code out into /srv/almighty-game and rebuilds
# the Docker container. Other branches are ignored. Installed by
# vultr/setup-git-deploy.sh; do not edit the copy on the server.
set -euo pipefail

BARE_DIR="/srv/git/almighty-game.git"
APP_DIR="/srv/almighty-game"
LOCK_FILE="/tmp/almighty-game-deploy.lock"
ZERO="0000000000000000000000000000000000000000"

deploy=0
while read -r _oldrev newrev refname; do
  if [ "$refname" = "refs/heads/main" ] && [ "$newrev" != "$ZERO" ]; then
    deploy=1
  fi
done

if [ "$deploy" -ne 1 ]; then
  echo "Only pushes to main are deployed. Nothing to do."
  exit 0
fi

# Serialize deploys if two pushes arrive at the same time.
exec 9>"$LOCK_FILE"
flock 9

echo "==> Deploying main to $APP_DIR"
git --git-dir="$BARE_DIR" --work-tree="$APP_DIR" checkout -f main
# Remove files that were deleted from the repo, but keep the server's .env.
git --git-dir="$BARE_DIR" --work-tree="$APP_DIR" clean -fd -e .env

cd "$APP_DIR"
if [ ! -f .env ]; then
  echo "ERROR: $APP_DIR/.env is missing. Run vultr/setup-git-deploy.sh from your computer." >&2
  exit 1
fi

echo "==> Building the image and starting the container"
docker compose up -d --build --remove-orphans
docker image prune -f >/dev/null

echo "==> Waiting for the app on 127.0.0.1:3000"
for _ in $(seq 1 20); do
  if curl -fsS -o /dev/null http://127.0.0.1:3000/; then
    echo "==> Deploy finished: $(git --git-dir="$BARE_DIR" rev-parse --short main) is live"
    exit 0
  fi
  sleep 2
done

echo "==> WARNING: the app did not answer on 127.0.0.1:3000. Check: docker logs almighty-game" >&2
exit 1
