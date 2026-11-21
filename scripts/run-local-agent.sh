#!/usr/bin/env bash
# Run the agent from a copy on local disk. ecosystem.config.cjs uses this when
# the repo's .ccm-agent.json sets `runtimeDir`.
#
# Every task starts a fresh runner process that loads the Cursor SDK's ~1,600
# dependency files, which costs tens of seconds per message on a network
# filesystem. The checkout stays the source of truth: dist is copied on every
# start and dependencies are redeployed when the lockfile changes. If the copy
# cannot be prepared, the agent starts from the checkout instead.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME="${1:?usage: run-local-agent.sh <runtimeDir> [agent args...]}"
shift
AGENT="$ROOT/packages/agent"
STORE="${CCM_PNPM_STORE:-$HOME/.local/share/pnpm/store}"

log() { echo "[local-runtime] $*" >&2; }

# A release still used by a detached runner must survive a redeploy.
prune_releases() {
    local keep="$1" dir
    for dir in "$RUNTIME"/agent-*; do
        [ -d "$dir" ] && [ "$dir" != "$keep" ] || continue
        grep -qsF "$dir/" /proc/[0-9]*/cmdline || rm -rf "$dir"
    done
}

# Prints the release directory. It mirrors the repo layout so the agent's
# `../../../.env` lookup from dist resolves inside the release.
prepare() {
    local stamp release package
    exec 9>"$RUNTIME/.lock" && flock 9 || return 1
    stamp=$(cat "$ROOT/pnpm-lock.yaml" "$AGENT/package.json" | sha256sum | cut -c1-12) || return 1
    release="$RUNTIME/agent-$stamp"
    package="$release/packages/agent"
    if [ ! -f "$release/.deployed" ]; then
        log "deploying dependencies to $release"
        rm -rf "$release"
        (cd "$ROOT" && pnpm --filter @ccmanager/agent deploy --prod --store-dir "$STORE" "$package") >&2 || return 1
        touch "$release/.deployed"
        prune_releases "$release"
    fi
    rsync -a --delete "$AGENT/dist/" "$package/dist/" || return 1
    ln -sfn "$ROOT/.env" "$release/.env" || return 1
    echo "$package"
}

mkdir -p "$RUNTIME"
if package=$(prepare); then
    log "starting from $package"
    exec node "$package/dist/index.js" "$@"
fi
log "could not prepare $RUNTIME; starting from the checkout"
exec node "$AGENT/dist/index.js" "$@"
