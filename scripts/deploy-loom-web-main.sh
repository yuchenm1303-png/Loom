#!/usr/bin/env bash
set -euo pipefail

SRC="${LOOM_WEB_SOURCE_DIR:-/opt/loom-web-main-src}"
DEPLOY="${LOOM_WEB_DEPLOY_DIR:-/opt/loom-web-deploy}"
ACCOUNT_DEPLOY="${LOOM_ACCOUNT_DEPLOY_DIR:-/opt/loom-account/services/loom_account/deploy}"
MARKER="$DEPLOY/deployed-main"
# The bundle lives outside the image so a UI change can land without restarting the
# gateway: its relay routes live in memory, and a restart drops every Host and client.
STATIC_DIR="${LOOM_WEB_STATIC_HOST_DIR:-/opt/loom-web-static}"
STATIC_MOUNT=/srv/loom-web/live-static
COMPOSE_STATIC="$DEPLOY/compose.static.yml"
LOCK_FILE="${LOOM_WEB_LOCK_FILE:-/var/lock/loom-web-autosync.lock}"
LOG_PREFIX='[loom-web-autosync]'

exec 9>"$LOCK_FILE"
flock -n 9 || exit 0

cd "$SRC"
git fetch -q origin main
remote="$(git rev-parse origin/main)"
deployed="$(cat "$MARKER" 2>/dev/null || true)"
if [[ "$remote" == "$deployed" ]]; then
  exit 0
fi

# Deployment checkout only: GitHub main is the sole source for the shared
# Desktop/Web renderer. No server-side UI overlay is permitted.
git reset --hard -q origin/main

# A healthy policy container is insufficient: Desktop/Host calls its public
# account-origin route. Keep the shared edge config synchronized as well.
caddy_file="${LOOM_EDGE_CADDYFILE:-/opt/termrelay/deploy/termrelay/Caddyfile}"
if [[ -f "$caddy_file" && -f services/loom_model_policy/server.py ]]; then
  route_candidate="$(mktemp)"
  python3 scripts/ensure_model_policy_route.py "$caddy_file" "$route_candidate"
  if ! cmp -s "$caddy_file" "$route_candidate"; then
    docker cp "$route_candidate" termrelay-caddy:/tmp/loom-policy-Caddyfile >/dev/null
    docker exec termrelay-caddy caddy validate --config /tmp/loom-policy-Caddyfile --adapter caddyfile >/dev/null
    cp "$caddy_file" "$caddy_file.before-policy-route"
    cp "$route_candidate" "$caddy_file"
    if ! docker exec termrelay-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
      cp "$caddy_file.before-policy-route" "$caddy_file"
      exit 14
    fi
  fi
  rm -f "$route_candidate"
  # No credential or inference request needed: missing model_id is a policy
  # validation error. A 404/502 here must never count as a successful deploy.
  curl -sS --max-time 15 -X POST -H 'Content-Type: application/json' \
    -d '{}' https://account.smirel.com/policy/v1/check 2>/dev/null | \
    python3 -c 'import json,sys; assert json.load(sys.stdin)["error"]["code"] == "INVALID_POLICY"'
fi

# What this push actually touches. Anything unknown (no marker, a rewritten history,
# the first run after this change) takes the full path.
relay_changed=1
bundle_changed=1
if [[ -n "$deployed" && -f "$COMPOSE_STATIC" ]] && git cat-file -e "$deployed^{commit}" 2>/dev/null; then
  if git diff --quiet "$deployed" "$remote" -- services/loom_web_gateway; then relay_changed=0; fi
  if git diff --quiet "$deployed" "$remote" -- desktop-react \
    ':(exclude)desktop-react/electron' \
    ':(exclude)desktop-react/src/mobile' \
    ':(exclude)desktop-react/mobile.html' \
    ':(exclude)desktop-react/vite.mobile.config.ts' \
    ':(exclude)desktop-react/scripts/tests' \
    ':(exclude)desktop-react/scripts/fixtures'; then bundle_changed=0; fi
fi

candidate="loom-web:autosync-${remote:0:12}"
# Never build the renderer here: it needs more memory than this host has and took every site on
# it down. The workflow "Web bundle" builds it; until that is done there is nothing to deploy.
bundle_ref=refs/remotes/origin/loom-web-bundle
if [[ "$relay_changed" == 1 || "$bundle_changed" == 1 ]]; then
  git fetch -q origin "+refs/heads/loom-web-bundle:$bundle_ref" 2>/dev/null || true
  bundled="$(git show "$bundle_ref:source-sha" 2>/dev/null || true)"
  if [[ "$bundled" != "$remote" ]]; then
    echo "$LOG_PREFIX waiting for the web bundle of main=${remote:0:12} (latest: ${bundled:0:12})"
    exit 0
  fi
  if ! git cat-file -e "$bundle_ref:bundle/index.html" || ! git cat-file -e "$bundle_ref:bundle/assets"; then
    echo "$LOG_PREFIX incomplete web bundle of main=${remote:0:12}" >&2
    exit 15
  fi
fi

if [[ "$relay_changed" == 1 ]]; then
  echo "$LOG_PREFIX building main=${remote:0:12} relay=$relay_changed bundle=$bundle_changed"
  docker build -q --target gateway \
    --build-arg "LOOM_BUILD_SHA=$remote" \
    -f services/loom_web_gateway/Dockerfile \
    -t "$candidate" . >/dev/null
fi

# The gateway's relay authentication depends on the account API. Build both
# from this same main checkout and activate the account service first.
account_source="$(git ls-tree HEAD -- services/__init__.py services/loom_account | sha256sum | cut -d ' ' -f1)"
account_running="$(docker inspect loom-account --format '{{index .Config.Labels "io.loom.account.source-tree"}}' 2>/dev/null || true)"
account_changed=0
account_candidate="loom-account:autosync-${remote:0:12}"
account_compose=(docker compose --project-directory "$ACCOUNT_DEPLOY" -f "$ACCOUNT_DEPLOY/docker-compose.yml")
if [[ -f "$ACCOUNT_DEPLOY/docker-compose.proxy.yml" ]]; then
  account_compose+=(-f "$ACCOUNT_DEPLOY/docker-compose.proxy.yml")
fi
if [[ "$account_running" != "$account_source" ]]; then
  [[ -f "$ACCOUNT_DEPLOY/docker-compose.yml" ]] || { echo 'Missing account deployment configuration' >&2; exit 12; }
  docker build -q -f services/loom_account/Dockerfile \
    --label "org.opencontainers.image.revision=$remote" \
    --label "io.loom.account.source-tree=$account_source" -t "$account_candidate" . >/dev/null
  docker tag "$(docker inspect loom-account --format '{{.Image}}')" loom-account:autosync-rollback
fi

if [[ "$relay_changed" == 1 ]]; then
  old_id="$(docker image inspect loom-web:independent --format '{{.Id}}' 2>/dev/null || true)"
  if [[ -n "$old_id" ]]; then
    docker tag "$old_id" loom-web:autosync-rollback
  fi
  docker tag "$candidate" loom-web:independent
fi

web_compose=(docker compose -f compose.prod.yml -f "$COMPOSE_STATIC")
static_backup=""

write_static_compose() {
  cat >"$COMPOSE_STATIC" <<COMPOSE
services:
  loom-web:
    environment:
      LOOM_WEB_STATIC_DIR: $STATIC_MOUNT
    volumes:
      - $STATIC_DIR:$STATIC_MOUNT:ro
COMPOSE
}

# Old hashed assets stay for the pages still open on them; the entry files flip last.
publish_static() {
  local staged
  mkdir -p "$STATIC_DIR"
  chmod 755 "$STATIC_DIR"
  staged="$(mktemp -d "$STATIC_DIR.staged.XXXXXX")"
  git archive "$bundle_ref" bundle | tar -C "$staged" --strip-components=1 -xf -
  printf '%s\n' "$remote" >"$staged/build-sha.txt"
  find "$staged" -type f -exec touch {} +
  chmod -R a+rX "$staged"
  if [[ -f "$STATIC_DIR/index.html" ]]; then
    static_backup="$(mktemp -d "$STATIC_DIR.backup.XXXXXX")"
    cp -p "$STATIC_DIR/index.html" "$static_backup/"
    if [[ -f "$STATIC_DIR/build-sha.txt" ]]; then cp -p "$STATIC_DIR/build-sha.txt" "$static_backup/"; fi
  fi
  tar -C "$staged" --exclude=./index.html --exclude=./build-sha.txt -cf - . | tar -C "$STATIC_DIR" -xf -
  cp -p "$staged/index.html" "$STATIC_DIR/index.html.next"
  mv -f "$STATIC_DIR/index.html.next" "$STATIC_DIR/index.html"
  cp -p "$staged/build-sha.txt" "$STATIC_DIR/build-sha.next"
  mv -f "$STATIC_DIR/build-sha.next" "$STATIC_DIR/build-sha.txt"
  rm -rf "$staged"
  if [[ -d "$STATIC_DIR/assets" ]]; then find "$STATIC_DIR/assets" -type f -mtime +14 -delete || true; fi
}

restore_static() {
  if [[ -n "$static_backup" ]]; then
    cp -pf "$static_backup/." "$STATIC_DIR/" 2>/dev/null || cp -pf "$static_backup"/* "$STATIC_DIR/"
  fi
}

rollback() {
  echo "$LOG_PREFIX candidate failed verification; rolling back" >&2
  restore_static
  if [[ "$relay_changed" == 1 ]] && docker image inspect loom-web:autosync-rollback >/dev/null 2>&1; then
    docker tag loom-web:autosync-rollback loom-web:independent
    (cd "$DEPLOY" && "${web_compose[@]}" up -d --force-recreate >/dev/null)
  fi
  if [[ "$account_changed" == 1 ]]; then
    docker tag loom-account:autosync-rollback loom-account:local
    "${account_compose[@]}" up -d --no-deps --force-recreate loom-account >/dev/null
  fi
  exit 13
}

if [[ "$account_running" != "$account_source" ]]; then
  docker tag "$account_candidate" loom-account:local
  account_changed=1
  "${account_compose[@]}" up -d --no-deps --force-recreate loom-account >/dev/null || rollback
  account_healthy=0
  for _ in $(seq 1 30); do
    if docker exec loom-account python -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:8787/healthz", timeout=3).read()' >/dev/null 2>&1; then
      account_healthy=1
      break
    fi
    sleep 2
  done
  [[ "$account_healthy" == 1 ]] || rollback
fi

if [[ "$relay_changed" == 1 || "$bundle_changed" == 1 ]]; then publish_static; fi

cd "$DEPLOY"
if [[ "$relay_changed" == 1 ]]; then
  write_static_compose
  "${web_compose[@]}" up -d --force-recreate >/dev/null || rollback
  healthy=0
  for _ in $(seq 1 30); do
    state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' loom-web 2>/dev/null || true)"
    if [[ "$state" == healthy ]]; then healthy=1; break; fi
    if [[ "$state" == unhealthy || "$state" == exited ]]; then break; fi
    sleep 2
  done
  [[ "$healthy" == 1 ]] || rollback

  actual="$(docker exec loom-web python -c 'import os; print(os.environ.get("LOOM_BUILD_SHA", ""))' 2>/dev/null || true)"
  [[ "$actual" == "$remote" ]] || rollback
fi

# Whichever way it landed, the running gateway must now report this commit's bundle.
if [[ "$relay_changed" == 1 || "$bundle_changed" == 1 ]]; then
  served="$(docker exec loom-web python -c 'import json, urllib.request; print(json.load(urllib.request.urlopen("http://127.0.0.1:8790/api/healthz", timeout=5))["buildSha"])' 2>/dev/null || true)"
  [[ "$served" == "$remote" ]] || rollback
fi

# The marker is written only after the running container proves which Git commit
# it contains. This prevents a successful-looking deploy marker from hiding a
# stale bundle.
tmp="$MARKER.tmp.$$"
printf '%s\n' "$remote" >"$tmp"
mv "$tmp" "$MARKER"

# Keep the stable production tag plus one rollback image; discard the per-build
# alias so repeated UI deploys do not accumulate tags forever.
if [[ "$relay_changed" == 1 ]]; then docker image rm "$candidate" >/dev/null 2>&1 || true; fi
if [[ -n "$static_backup" ]]; then rm -rf "$static_backup"; fi
if [[ "$account_changed" == 1 ]]; then docker image rm "$account_candidate" >/dev/null 2>&1 || true; fi
echo "$LOG_PREFIX deployed main=${remote:0:12} relay=$relay_changed bundle=$bundle_changed"
