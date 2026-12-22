#!/usr/bin/env bash
# Drives `run.sh gates` against stub kind, kubectl and podman, in a throwaway
# git checkout. It covers success, a failed job, a set -e failure, a signal, and
# a checkout that changes during the copy. No cluster is needed.
# Usage: test/kind/run-test.sh
set -uo pipefail

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/stratos-kind-test.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
failures=0

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

expect() {
  local what="$1" got="$2" want="$3"
  [ "$got" = "$want" ] || fail "$what: got '$got', want '$want'"
}

has_call() { grep -qE -- "$1" "$CALLS"; }
expect_call() { has_call "$1" || fail "$CURRENT: no call matching $1"; }
expect_no_call() { ! has_call "$1" || fail "$CURRENT: unexpected call matching $1"; }
line_of() { grep -nE -- "$1" "$CALLS" | head -1 | cut -d: -f1; }

make_stubs() {
  mkdir -p "$ROOT/bin"
  cat >"$ROOT/bin/kind" <<'S'
#!/usr/bin/env bash
echo "kind $*" >>"$CALLS"
[ "$1 $2" = "get clusters" ] && echo stratos-kind
exit 0
S
  cat >"$ROOT/bin/podman" <<'S'
#!/usr/bin/env bash
echo "podman $*" >>"$CALLS"
case "$1 $2" in
  "info --format") echo /store ;;
  "container inspect") echo NODE123 ;;
  "network exists") exit 1 ;;
esac
exit 0
S
  cat >"$ROOT/bin/kubectl" <<'S'
#!/usr/bin/env bash
# Drops the leading --kubeconfig, --context and --namespace options.
context="" namespace=""
while [ "${1:-}" = --kubeconfig ] || [ "${1:-}" = --context ] || [ "${1:-}" = --namespace ]; do
  [ "$1" != --context ] || context="$2"
  [ "$1" != --namespace ] || namespace="$2"
  shift 2
done
echo "$*" >>"$CALLS"
# Every call must stay in the script's own cluster and namespace.
# Only `create -f -` and `apply -f` take their namespace from the manifest.
[ "$context" = kind-stratos-kind ] && { [ "$namespace" = stratos-kind ] || [[ "$*" == "create -f -" || "$*" == "apply -f "* ]]; } || echo "$*" >>"$SCENARIO_DIR/scope-errors"
S_DIR="$SCENARIO_DIR"
case "$1" in
  rollout) exit 0 ;;
  get)
    case "$2" in
      jobs,configmaps)
        [ "$SCENARIO" != listfail ] || exit 1
        [ ! -f "$S_DIR/earlier" ] || echo job.batch/stratos-kind-gates-old ;;
      pods)
        case "$*" in
          *running.startedAt*)
            if [ "$SCENARIO" = moved ] && [ ! -f "$S_DIR/moved" ]; then
              touch "$S_DIR/moved"
              git -C "$REPO" -c user.name=t -c user.email=t@t.invalid -c commit.gpgsign=false commit -q --allow-empty -m moved
            elif [ "$SCENARIO" = dirty ] && [ ! -f "$S_DIR/moved" ]; then
              touch "$S_DIR/moved"
              echo x >"$REPO/untracked"
            fi
            echo started ;;
          *"--output name"*)
            # What is left of the Job's pods after it was deleted.
            [ "$SCENARIO" != podremains ] || echo pod/pod-1 ;;
          *.metadata.name*) echo pod-1 ;;
        esac ;;
      job)
        case "$*" in
          *succeeded*) [ "$SCENARIO" = jobfail ] || echo 1 ;;
          *failed*) [ "$SCENARIO" != jobfail ] || echo 1 ;;
        esac ;;
    esac
    exit 0 ;;
  exec)
    case "$*" in
      *"SELECT datname"*) cat "$S_DIR/dbs" ;;
      *"DROP DATABASE"*)
        db="$(grep -oE 'stratos_test_[0-9a-f]+' <<<"$*")"
        grep -vx "$db" "$S_DIR/dbs" >"$S_DIR/dbs.new"; mv "$S_DIR/dbs.new" "$S_DIR/dbs" ;;
      *"test -e /work/logs/exit-status"*) case "$SCENARIO" in signal | killed* | deletefail | podremains) exit 1 ;; esac ;;
    esac
    exit 0 ;;
  create)
    if [ "$2" = -f ]; then
      cat >/dev/null
      touch "$S_DIR/job-created"
      case "$SCENARIO" in signal | createfail | deletefail | podremains) echo stratos_test_abc123 >>"$S_DIR/dbs" ;; esac
      [ "$SCENARIO" != createfail ] || exit 1
    fi
    exit 0 ;;
  logs)
    case "$SCENARIO" in signal | killed* | deletefail | podremains)
      touch "$S_DIR/logs-started"
      # The stream ends when the Job is deleted, as it does with a pod.
      while [ ! -f "$S_DIR/job-deleted" ]; do sleep 0.2; done ;;
    *) echo log-line ;;
    esac
    exit 0 ;;
  cp) mkdir -p "${@: -1}"; echo "[00] exit 0" >"${@: -1}/summary.txt"; exit 0 ;;
  delete)
    case "$*" in
      *"job,configmap"*)
        [ "$SCENARIO" != deletefail ] || exit 1
        touch "$S_DIR/job-deleted" ;;
    esac
    rm -f "$S_DIR/earlier"
    exit 0 ;;
esac
exit 0
S
  chmod +x "$ROOT/bin/"*
}

# Starts one scenario in its own checkout, state directory and database list.
setup() {
  CURRENT="$1"
  export SCENARIO="$1"
  export SCENARIO_DIR="$ROOT/$1"
  REPO="$SCENARIO_DIR/repo"
  export REPO CALLS="$SCENARIO_DIR/calls.log"
  mkdir -p "$REPO/test" "$SCENARIO_DIR/state"
  cp -r "$SELF" "$REPO/test/kind"
  rm -f "$REPO/test/kind/run-test.sh"
  git -C "$REPO" init -q
  git -C "$REPO" add -A
  git -C "$REPO" -c user.name=t -c user.email=t@t.invalid -c commit.gpgsign=false commit -q -m init
  REPO="$(cd "$REPO" && pwd -P)"
  export REPO
  : >"$CALLS"
  # One database was there before the run and must survive it.
  printf 'postgres\nstratos_test_ffff\n' >"$SCENARIO_DIR/dbs"
  local state="$SCENARIO_DIR/state"
  touch "$state/created-by-stratos-kind" "$state/kubeconfig"
  echo /store >"$state/podman-storage"
  echo NODE123 >"$state/node-id"
  echo "$REPO" >"$state/checkout"
  export STRATOS_KIND_STATE_DIR="$state" STRATOS_KIND_LOG_DIR="$SCENARIO_DIR/logs"
  export PATH="$ROOT/bin:$PATH"
}

run_gates() {
  bash "$REPO/test/kind/run.sh" gates >"$SCENARIO_DIR/out.log" 2>&1
}

expect_scope() {
  [ ! -s "$SCENARIO_DIR/scope-errors" ] || fail "$CURRENT: a call left the cluster or namespace: $(head -1 "$SCENARIO_DIR/scope-errors")"
}

expect_db_state() {
  expect_scope
  grep -qx stratos_test_ffff "$SCENARIO_DIR/dbs" || fail "$CURRENT: dropped a database it did not create"
}

make_stubs

setup success
touch "$SCENARIO_DIR/earlier"
run_gates
expect "success exit" "$?" 0
expect_no_call 'delete job,configmap'
first_delete="$(line_of '^delete .*stratos-kind-gates-old')"
first_baseline="$(line_of 'SELECT datname')"
[ -n "$first_delete" ] && [ "$first_delete" -lt "$first_baseline" ] ||
  fail "success: earlier Job not deleted before the database baseline"
expect_call 'delete .*--cascade=foreground'
expect_call 'cp '
expect_db_state

setup jobfail
run_gates
expect "jobfail exit" "$?" 1
expect_no_call 'delete job,configmap'
grep -q 'gates exit 1' "$SCENARIO_DIR/out.log" || fail "jobfail: no result line"
expect_scope

setup createfail
run_gates
expect "createfail exit" "$?" 1
expect_call 'delete job,configmap stratos-kind-gates-.* --ignore-not-found --cascade=foreground'
grep -q 'did not finish' "$SCENARIO_DIR/out.log" || fail "createfail: no abort message"
! grep -qx stratos_test_abc123 "$SCENARIO_DIR/dbs" || fail "createfail: left the database that the run created"
expect_db_state

setup listfail
touch "$SCENARIO_DIR/earlier"
run_gates
[ "$?" -ne 0 ] || fail "listfail: the run went on after the list of earlier runs failed"
expect_no_call '^create '
expect_no_call 'DROP DATABASE'
expect_no_call 'SELECT datname'

setup down-locked
flock "$SCENARIO_DIR/state/gates.lock" sleep 30 &
holder=$!
sleep 0.5
bash "$REPO/test/kind/run.sh" down >"$SCENARIO_DIR/out.log" 2>&1
[ "$?" -ne 0 ] || fail "down-locked: down ran while a gates run held the lock"
kill "$holder"
wait "$holder" 2>/dev/null
[ -e "$SCENARIO_DIR/state/gates.lock" ] || fail "down-locked: removed the lock file"

# Starts `run.sh gates` in the background and waits until its log follower runs.
start_gates() {
  rm -f "$SCENARIO_DIR/logs-started"
  bash "$REPO/test/kind/run.sh" gates >"$SCENARIO_DIR/out.log" 2>&1 &
  pid=$!
  for _ in $(seq 100); do [ -f "$SCENARIO_DIR/logs-started" ] && return 0; sleep 0.1; done
  fail "$CURRENT: the log follower never started"
  sed 's/^/  | /' "$SCENARIO_DIR/out.log" >&2
  kill -KILL "$pid" 2>/dev/null
  return 1
}

lock_released() {
  local _
  for _ in $(seq 100); do
    flock --nonblock "$SCENARIO_DIR/state/gates.lock" true && return 0
    sleep 0.1
  done
  return 1
}

# SIGKILL gives the script no chance to clean up, so only the lock is judged.
kill_gates_run() {
  local status
  start_gates || return 0
  kill -KILL "$pid"
  wait "$pid" 2>/dev/null
  status=$?
  expect "$CURRENT status" "$status" 137
  lock_released && return 0
  touch "$SCENARIO_DIR/job-deleted"
  return 1
}

setup killed
kill_gates_run || fail "killed: the log follower still holds the lock"
touch "$SCENARIO_DIR/job-deleted"

# The same scenario must fail when the follower inherits the lock.
setup killed-without-close
sed -i 's/ 9>&- &$/ \&/' "$REPO/test/kind/run.sh"
if git -C "$REPO" diff --quiet -- test/kind/run.sh; then
  fail "killed-without-close: the script was not changed"
fi
git -C "$REPO" -c user.name=t -c user.email=t@t.invalid -c commit.gpgsign=false commit -qam mutant
if kill_gates_run; then
  fail "killed-without-close: the scenario did not notice the inherited lock"
fi
touch "$SCENARIO_DIR/job-deleted"

setup signal
start_gates
kill -TERM "$pid"
wait "$pid"
expect "signal exit" "$?" 143
expect_call 'delete job,configmap stratos-kind-gates-.* --ignore-not-found --cascade=foreground'
[ "$(line_of '^delete job,configmap')" -lt "$(line_of 'DROP DATABASE')" ] ||
  fail "signal: dropped a database before the Job was deleted"
! grep -qx stratos_test_abc123 "$SCENARIO_DIR/dbs" || fail "signal: left the database that the run created"
expect_db_state

# A Job that cannot be deleted, or a pod that is still there, may still write
# databases. The run keeps them, ends its follower and keeps the exit status.
for left in deletefail podremains; do
  setup "$left"
  start_gates
  kill -TERM "$pid"
  timeout 60 bash -c 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done' _ "$pid"
  expect "$left ended" "$?" 0
  wait "$pid"
  expect "$left exit" "$?" 143
  expect_no_call 'DROP DATABASE'
  grep -q 'may still be running' "$SCENARIO_DIR/out.log" || fail "$left: no warning"
  grep -qx stratos_test_abc123 "$SCENARIO_DIR/dbs" || fail "$left: dropped a database while the pod may run"
  expect_db_state
  touch "$SCENARIO_DIR/job-deleted"
done

setup up-locked
flock "$SCENARIO_DIR/state/gates.lock" sleep 30 &
holder=$!
sleep 0.5
bash "$REPO/test/kind/run.sh" up >"$SCENARIO_DIR/out.log" 2>&1
[ "$?" -ne 0 ] || fail "up-locked: up ran while a gates run held the lock"
kill "$holder"
wait "$holder" 2>/dev/null
expect_no_call '^podman update'
expect_no_call '^apply '
expect_no_call '^kind create'

setup up
bash "$REPO/test/kind/run.sh" up >"$SCENARIO_DIR/out.log" 2>&1
expect "up exit" "$?" 0
expect_call '^podman update'
expect_call '^apply '
lock_released || fail "up: the lock is held after up ended"
expect_scope

for drift in moved dirty; do
  setup "$drift"
  run_gates
  expect "$drift exit" "$?" 1
  expect_no_call '^cp '
  expect_call 'delete job stratos-kind-gates-.* --ignore-not-found --cascade=foreground'
  expect_scope
  grep -qE 'moved from|changed during the copy' "$SCENARIO_DIR/out.log" || fail "$drift: no drift message"
done

if [ "$failures" -eq 0 ]; then
  echo "run.sh scenarios passed"
else
  echo "$failures check(s) failed" >&2
  exit 1
fi
