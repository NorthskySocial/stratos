#!/usr/bin/env bash
# Runs the gates inside the Job pod. run.sh starts the Job; do not run this
# script on a host.
# Every step runs, also after a failed step.
set -uo pipefail

readonly SOURCE_DIR=/work/src
readonly LOG_DIR=/work/logs
readonly RUN_DIR=/run/stratos-kind
readonly TOOLS_DIR=/work/tools
readonly COLLECT_TIMEOUT_SECONDS=600

failed_steps=0
summary=()

step() {
  local name="$1"
  shift
  local log="$LOG_DIR/$name.log" started status seconds line
  echo "=== $name: $*"
  started=$(date +%s)
  "$@" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  seconds=$(($(date +%s) - started))
  printf '%s\t%s\t%s\t%s\n' "$name" "$status" "$seconds" "$*" >>"$LOG_DIR/commands.tsv"
  line="[$name] exit $status (${seconds}s)"
  echo "$line"
  summary+=("$line")
  if [ "$status" -ne 0 ]; then
    failed_steps=$((failed_steps + 1))
  fi
}

# The two git steps need a repository. The checkout metadata stays on the host,
# so the copied files become the base commit.
commit_snapshot() {
  git init --quiet --initial-branch=snapshot &&
    git add --force --pathspec-from-file="$RUN_DIR/files" --pathspec-file-nul &&
    git -c user.name='Spike Spiegel' -c user.email=spike@bebop.invalid \
      commit --quiet --message=snapshot
}

# step calls this function by name.
# shellcheck disable=SC2329
install_dependencies() {
  npm install --global --prefix "$TOOLS_DIR" "pnpm@$PNPM_VERSION" &&
    pnpm install --frozen-lockfile
}

# git status exits 0 when it prints changes, so the output decides the step.
# step calls this function by name.
# shellcheck disable=SC2329
require_clean_client_source() {
  local changes
  changes=$(git status --porcelain -- stratos-client/src) || return
  [ -z "$changes" ] && return
  printf '%s\n' "$changes"
  return 1
}

cd "$SOURCE_DIR" || exit 90
export PATH="$TOOLS_DIR/bin:$PATH"
printf 'step\texit\tseconds\tcommand\n' >"$LOG_DIR/commands.tsv"
commit_snapshot || exit 91
lockfile_before=$(sha256sum pnpm-lock.yaml | cut -d' ' -f1)

step 00-install install_dependencies
step 01-format-check pnpm run format:check
step 02-lint pnpm run lint
step 03-build pnpm run build
step 04-lexicons-gen-diff git diff --exit-code -- stratos-client/src/lexicons.gen.ts
step 05-client-src-status require_clean_client_source
step 06-typecheck pnpm run typecheck
step 07-test pnpm test
step 08-core-test pnpm --filter @northskysocial/stratos-core test

{
  printf 'checkout_head\t%s\n' "$(cat "$RUN_DIR/head")"
  printf 'node\t%s\n' "$(node --version)"
  printf 'pnpm\t%s\n' "$(pnpm --version)"
  printf 'pnpm_store\t%s\n' "$(pnpm store path)"
  printf 'lockfile_sha256_before\t%s\n' "$lockfile_before"
  printf 'lockfile_sha256_after\t%s\n' "$(sha256sum pnpm-lock.yaml | cut -d' ' -f1)"
  printf 'client_src_status_bytes\t%s\n' "$(wc -c <"$LOG_DIR/05-client-src-status.log")"
} >"$LOG_DIR/receipt.tsv"
git status --porcelain >"$LOG_DIR/status-after.txt"

result=0
if [ "$failed_steps" -ne 0 ]; then
  result=1
fi
{
  printf '%s\n' "${summary[@]}"
  echo "failed steps: $failed_steps"
} | tee "$LOG_DIR/summary.txt"

# The logs are in the pod. Wait until run.sh has copied them.
echo "$result" >"$LOG_DIR/exit-status"
waited=0
while [ ! -e "$LOG_DIR/collected" ] && [ "$waited" -lt "$COLLECT_TIMEOUT_SECONDS" ]; do
  sleep 1
  waited=$((waited + 1))
done
exit "$result"
