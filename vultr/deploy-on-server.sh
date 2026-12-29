#!/usr/bin/env bash
# Runs ON the Vultr server as user deploy. Installed as /usr/local/bin/almighty-deploy
# (root-owned) by vultr/setup-git-deploy.sh; do not edit the installed copy.
#
# Pulls from GitHub into /srv/almighty-game and rebuilds the Docker container.
# With a commit SHA it deploys exactly that commit (the one GitHub Actions
# compiled), after checking that the commit is part of origin/main.
#
# Used by GitHub Actions through a restricted SSH key (forced command):
#   ssh -i actions_key deploy@SERVER "deploy <40-char commit sha>"
# And by hand over SSH:
#   ssh vultr-docker almighty-deploy
set -euo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

REPO_URL="https://github.com/samsrose/almightygoat.git"
BRANCH="main"
APP_DIR="/srv/almighty-game"
LOCK_FILE="/home/deploy/.cache/almighty-game-deploy.lock"

# Accept only "deploy" or "deploy <40-char commit sha>" as the SSH command.
TARGET=""
if [ -n "${SSH_ORIGINAL_COMMAND:-}" ]; then
  read -r cmd arg _ <<<"$SSH_ORIGINAL_COMMAND" || true
  if [ "${cmd:-}" != "deploy" ]; then
    echo "Refused: this key can only run: deploy [commit-sha]" >&2
    exit 1
  fi
  if [ -n "${arg:-}" ]; then
    if [[ "$arg" =~ ^[0-9a-f]{40}$ ]]; then
      TARGET="$arg"
    else
      echo "Refused: the commit must be a full 40-character hex SHA" >&2
      exit 1
    fi
  fi
fi

# One deploy at a time. The lock lives in deploy's home so other users cannot block it.
mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
flock 9

if [ ! -d "$APP_DIR/.git" ]; then
  echo "ERROR: $APP_DIR is not a git clone. Run vultr/setup-git-deploy.sh." >&2
  exit 1
fi
cd "$APP_DIR"
# The checkout may only ever pull from the GitHub repository.
git remote set-url origin "$REPO_URL"

echo "==> Fetching $BRANCH from $REPO_URL"
git fetch --prune origin "$BRANCH"

TIP="$(git rev-parse "origin/$BRANCH")"
if [ -n "$TARGET" ]; then
  # Only the current head of origin/main may be deployed: no rollbacks or replays.
  if [ "$TARGET" != "$TIP" ]; then
    echo "ERROR: commit $TARGET is not the head of origin/$BRANCH ($TIP)." >&2
    echo "Push a new commit to $BRANCH and let GitHub Actions run again." >&2
    exit 1
  fi
  SHA="$TARGET"
else
  SHA="$TIP"
fi

PREV="$(git rev-parse HEAD 2>/dev/null || echo none)"
echo "==> Checking out $SHA (was $(git rev-parse --short HEAD 2>/dev/null || echo none))"
git checkout -f -B "$BRANCH" "$SHA"
# Remove files deleted from the repo. Ignored files (such as .env) stay.
git clean -fd

if [ ! -f .env ]; then
  echo "ERROR: $APP_DIR/.env is missing. Run vultr/setup-git-deploy.sh." >&2
  exit 1
fi

echo "==> Building the image and starting the container"
if ! docker compose up -d --build --remove-orphans; then
  echo "ERROR: build or start failed. The old container keeps running; moving the checkout back to $(git rev-parse --short "$PREV" 2>/dev/null || echo none)." >&2
  if [ "$PREV" != "none" ]; then
    git checkout -f -B "$BRANCH" "$PREV"
  fi
  exit 1
fi

echo "==> Waiting for the app on 127.0.0.1:3000"
for _ in $(seq 1 20); do
  if curl -fsS -o /dev/null http://127.0.0.1:3000/; then
    docker image prune -f >/dev/null
    echo "==> Deploy finished: $(git rev-parse --short HEAD) is live"
    exit 0
  fi
  sleep 2
done

echo "==> WARNING: the new container did not answer on 127.0.0.1:3000. Check: docker logs almighty-game" >&2
echo "    The checkout stays at the new commit $(git rev-parse --short HEAD) to match the running container." >&2
exit 1
