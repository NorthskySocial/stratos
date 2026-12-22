#!/usr/bin/env bash
# Kubernetes test environment for Stratos: kind with rootless podman.
# Usage: test/kind/run.sh up|gates|down
set -euo pipefail

readonly CLUSTER=stratos-kind
readonly NAMESPACE=stratos-kind
readonly NODE_CONTAINER="$CLUSTER-control-plane"
readonly NETWORK=stratos-kind
readonly CONTEXT="kind-$CLUSTER"
readonly POSTGRES=deployment/stratos-kind-postgres
readonly POD_START_TIMEOUT_SECONDS=900
readonly GATES_TIMEOUT_SECONDS=3600
# The whole cluster runs in one container, and podman limits it to 2048 tasks.
# The parallel build and test workers need more.
readonly NODE_PIDS_LIMIT=16384

KIND_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
CHECKOUT="$(cd "$KIND_DIR/../.." && pwd -P)"
# Holds the private kubeconfig and the record of what this script created.
STATE_DIR="${STRATOS_KIND_STATE_DIR:-$HOME/.local/state/stratos-kind}"
readonly KIND_DIR CHECKOUT STATE_DIR
readonly KUBECONFIG_FILE="$STATE_DIR/kubeconfig"
# Present only in a state directory that this script created.
readonly STATE_MARKER="$STATE_DIR/created-by-stratos-kind"

export KIND_EXPERIMENTAL_PROVIDER=podman
export KIND_EXPERIMENTAL_PODMAN_NETWORK="$NETWORK"

die() {
  echo "stratos-kind: $*" >&2
  exit 1
}

require_tools() {
  local tool
  for tool in flock git kind kubectl podman; do
    command -v "$tool" >/dev/null || die "$tool is not installed"
  done
}

kube() {
  kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" "$@"
}

kube_ns() {
  kube --namespace "$NAMESPACE" "$@"
}

cluster_exists() {
  local clusters
  clusters="$(kind get clusters)" || die "kind cannot list clusters"
  grep -qxF "$CLUSTER" <<<"$clusters"
}

recorded() {
  [ -f "$STATE_DIR/$1" ] && cat "$STATE_DIR/$1"
}

require_own_state_dir() {
  [ -e "$STATE_DIR" ] || [ -L "$STATE_DIR" ] || return 0
  [ -f "$STATE_MARKER" ] ||
    die "$STATE_DIR exists, but this script did not create it"
}

create_state_dir() {
  [ ! -d "$STATE_DIR" ] || return 0
  mkdir -p "$(dirname "$STATE_DIR")"
  mkdir -m 700 "$STATE_DIR"
  touch "$STATE_MARKER"
}

podman_storage() {
  podman info --format '{{.Store.GraphRoot}}'
}

# XDG_DATA_HOME selects the podman storage. In other storage the cluster looks
# absent, so no command may continue there.
require_recorded_storage() {
  local expected actual
  expected="$(recorded podman-storage)" || return 0
  actual="$(podman_storage)"
  [ "$actual" = "$expected" ] ||
    die "the cluster is in podman storage $expected, but podman now uses $actual"
}

require_owned_cluster() {
  local expected actual
  expected="$(recorded node-id)" ||
    die "cluster $CLUSTER exists, but $STATE_DIR has no record that this script created it"
  actual="$(podman container inspect --format '{{.Id}}' "$NODE_CONTAINER")" ||
    die "cannot inspect $NODE_CONTAINER"
  [ "$actual" = "$expected" ] ||
    die "$NODE_CONTAINER is not the container that this script created"
  [ -f "$KUBECONFIG_FILE" ] || die "$KUBECONFIG_FILE is missing"
}

require_mounted_checkout() {
  local mounted
  mounted="$(recorded checkout)" || die "$STATE_DIR does not name the mounted checkout"
  [ "$mounted" = "$CHECKOUT" ] ||
    die "the cluster mounts $mounted, not $CHECKOUT; run 'down' there, then 'up' here"
}

# A gates run compares databases against its baseline, so no command may change
# the cluster under it. Holds the lock until the script ends. Processes that
# outlive the script must not inherit it: start them with 9>&-.
take_gates_lock() {
  [ -z "${GATES_LOCK_HELD:-}" ] || return 0
  [ -d "$STATE_DIR" ] || return 0
  exec 9>>"$STATE_DIR/gates.lock"
  flock --nonblock 9 || die "a gates run uses this cluster; stop it first"
  GATES_LOCK_HELD=1
}

create_cluster() {
  case "$CHECKOUT" in
    *[\'\"\|\&\\#:]*) die "the checkout path holds a character that the config cannot take" ;;
  esac
  if podman network exists "$NETWORK"; then
    [ "$(podman network inspect --format '{{.ID}}' "$NETWORK")" = "$(recorded network-id)" ] ||
      die "podman network $NETWORK exists, but this script did not create it"
  fi

  create_state_dir
  take_gates_lock
  rm -f "$STATE_DIR/node-id"
  podman_storage >"$STATE_DIR/podman-storage"
  sed "s|__STRATOS_CHECKOUT__|$CHECKOUT|" "$KIND_DIR/cluster.yaml" >"$STATE_DIR/cluster.yaml"

  local status=0
  kind create cluster --config "$STATE_DIR/cluster.yaml" \
    --kubeconfig "$KUBECONFIG_FILE" --wait 5m 9>&- || status=$?
  # kind keeps the network when it fails, so record it in both cases.
  if podman network exists "$NETWORK"; then
    podman network inspect --format '{{.ID}}' "$NETWORK" >"$STATE_DIR/network-id"
  fi
  [ "$status" -eq 0 ] || die "kind create cluster failed with exit $status"

  podman container inspect --format '{{.Id}}' "$NODE_CONTAINER" >"$STATE_DIR/node-id"
  echo "$CHECKOUT" >"$STATE_DIR/checkout"
}

up() {
  take_gates_lock
  if cluster_exists; then
    require_owned_cluster
    require_mounted_checkout
  else
    create_cluster
  fi
  podman update --pids-limit "$NODE_PIDS_LIMIT" "$NODE_CONTAINER" >/dev/null
  kube apply -f "$KIND_DIR/manifests/namespace.yaml"
  kube apply -f "$KIND_DIR/manifests"
  kube_ns rollout status "$POSTGRES" --timeout=10m
}

run_sql() {
  kube_ns exec "$POSTGRES" -- psql -U stratos -d postgres -Atc "$1"
}

list_databases() {
  run_sql 'SELECT datname FROM pg_database' | LC_ALL=C sort
}

# A suite that skips or fails its teardown leaves its database on the server.
# Fails when the run left one, after it drops each of them.
drop_leaked_databases() {
  local log_dir="$1" added leaked database
  added="$(LC_ALL=C comm -13 "$log_dir/databases-before.txt" "$log_dir/databases-after.txt")" ||
    return
  leaked="$(grep -E '^stratos_test_[0-9a-f]+$' <<<"$added" || true)"
  [ -n "$leaked" ] || return 0
  while IFS= read -r database; do
    echo "stratos-kind: the run left test database $database; dropping it" >&2
    run_sql "DROP DATABASE $database WITH (FORCE)" >/dev/null ||
      echo "stratos-kind: cannot drop $database" >&2
  done <<<"$leaked"
  return 1
}

# The git steps judge a commit, so the copied files must equal that commit.
require_committed_checkout() {
  local changes
  changes="$(git -C "$CHECKOUT" status --porcelain --untracked-files=normal)" ||
    die "git cannot read the status of $CHECKOUT"
  [ -z "$changes" ] ||
    die "$CHECKOUT has uncommitted or untracked files; commit or remove them:
$changes"
}

# The Job copies the files after this script recorded the commit. A change in
# between would make the run test files that are not that commit. Call this
# after the copy ended.
require_unchanged_checkout() {
  local recorded_head="$1" head changes
  head="$(git -C "$CHECKOUT" rev-parse HEAD)" ||
    { echo "stratos-kind: git cannot read HEAD of $CHECKOUT" >&2; return 1; }
  if [ "$head" != "$recorded_head" ]; then
    echo "stratos-kind: HEAD of $CHECKOUT moved from $recorded_head to $head during the copy" >&2
    return 1
  fi
  changes="$(git -C "$CHECKOUT" status --porcelain --untracked-files=normal)" ||
    { echo "stratos-kind: git cannot read the status of $CHECKOUT" >&2; return 1; }
  if [ -n "$changes" ]; then
    echo "stratos-kind: $CHECKOUT changed during the copy:
$changes" >&2
    return 1
  fi
}

# Earlier runs that were killed hard can leave a Job that still writes
# databases. Delete them and wait until their pods stop, before the baseline.
stop_earlier_gates() {
  local listing earlier
  # A failed list must stop the run, so it is not part of the pipeline.
  listing="$(kube_ns get jobs,configmaps --output name)"
  mapfile -t earlier < <(grep -E '/stratos-kind-gates-' <<<"$listing" || true)
  [ "${#earlier[@]}" -gt 0 ] || return 0
  echo "stratos-kind: deleting earlier gates runs: ${earlier[*]}" >&2
  kube_ns delete "${earlier[@]}" --ignore-not-found --cascade=foreground
}

# Succeeds when the Job is gone and no pod of it is left.
job_stopped() {
  local pods
  kube_ns delete job,configmap "$1" --ignore-not-found --cascade=foreground || return 1
  pods="$(kube_ns get pods --selector "job-name=$1" --output name)" || return 1
  [ -z "$pods" ]
}

# Ends the log follower. It ends by itself once the pod is gone; otherwise it
# would block, so it gets a few seconds and then a kill.
end_log_follower() {
  local pid="$1" waited=0
  [ -n "$pid" ] || return 0
  while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 20 ]; do
    sleep 0.5
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    pkill -P "$pid" 2>/dev/null
    kill "$pid" 2>/dev/null
  fi
  wait "$pid" 2>/dev/null
}

# Runs on any exit of a gates run that did not finish: a signal, or a failed
# command under set -e. It stops this run's Job and, only when the pod is gone,
# drops the databases that this run created. A pod that may still run could
# create more, so then the databases stay. It keeps the exit status.
abort_gates() {
  local status=$?
  set +e
  trap - EXIT INT TERM HUP
  echo "stratos-kind: gates run $GATES_JOB did not finish; stopping it" >&2
  if job_stopped "$GATES_JOB"; then
    end_log_follower "$GATES_LOGS_PID"
    if list_databases >"$GATES_LOG_DIR/databases-after.txt"; then
      drop_leaked_databases "$GATES_LOG_DIR"
    else
      echo "stratos-kind: cannot list databases; $GATES_JOB may have left some" >&2
    fi
  else
    end_log_follower "$GATES_LOGS_PID"
    echo "stratos-kind: $GATES_JOB may still be running; its databases stay. Run 'down', or delete the Job, and drop stratos_test_* databases by hand" >&2
  fi
  exit "$status"
}

pod_field() {
  kube_ns get pods --selector "job-name=$1" --output "jsonpath={.items[0]$2}" 2>/dev/null
}

wait_for_gates_container() {
  local job="$1" deadline=$((SECONDS + POD_START_TIMEOUT_SECONDS)) started init_failure
  while [ "$SECONDS" -lt "$deadline" ]; do
    started="$(pod_field "$job" '.status.containerStatuses[0].state.running.startedAt' || true)"
    started+="$(pod_field "$job" '.status.containerStatuses[0].state.terminated.exitCode' || true)"
    [ -z "$started" ] || return 0
    init_failure="$(pod_field "$job" '.status.initContainerStatuses[0].state.terminated.exitCode' || true)"
    if [ -n "$init_failure" ] && [ "$init_failure" != 0 ]; then
      return 1
    fi
    sleep 2
  done
  return 1
}

wait_for_results() {
  local pod="$1" job="$2" deadline=$((SECONDS + GATES_TIMEOUT_SECONDS))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if kube_ns exec "$pod" --container gates -- test -e /work/logs/exit-status 2>/dev/null; then
      return 0
    fi
    [ -z "$(pod_field "$job" '.status.containerStatuses[0].state.terminated.exitCode' || true)" ] ||
      return 1
    sleep 3
  done
  return 1
}

wait_for_job_result() {
  local job="$1" deadline=$((SECONDS + 300)) succeeded failed
  while [ "$SECONDS" -lt "$deadline" ]; do
    succeeded="$(kube_ns get job "$job" --output 'jsonpath={.status.succeeded}')"
    failed="$(kube_ns get job "$job" --output 'jsonpath={.status.failed}')"
    [ "$succeeded" != 1 ] || return 0
    [ "${failed:-0}" = 0 ] || return 1
    sleep 2
  done
  return 1
}

gates() {
  cluster_exists || die "cluster $CLUSTER does not exist; run 'up' first"
  require_owned_cluster
  require_mounted_checkout
  # The leak check at the end would drop the databases of a parallel run.
  exec 9>"$STATE_DIR/gates.lock"
  flock --nonblock 9 || die "another gates run uses this cluster"
  kube_ns rollout status "$POSTGRES" --timeout=5m
  require_committed_checkout
  local recorded_head
  recorded_head="$(git -C "$CHECKOUT" rev-parse HEAD)"

  local job log_dir run_files
  job="stratos-kind-gates-$(date -u +%Y%m%d-%H%M%S)-$$"
  log_dir="${STRATOS_KIND_LOG_DIR:-$STATE_DIR/logs}/$job"
  [ ! -e "$log_dir" ] || die "$log_dir exists"
  mkdir -p "$log_dir"
  run_files="$log_dir/job-input"
  mkdir "$run_files"
  git -C "$CHECKOUT" ls-files -z >"$run_files/files"
  echo "$recorded_head" >"$run_files/head"

  stop_earlier_gates
  list_databases >"$log_dir/databases-before.txt"
  # An interrupted or failed run must not leave a Job that still writes to the
  # cluster, or a database that it created.
  GATES_JOB="$job"
  GATES_LOG_DIR="$log_dir"
  GATES_LOGS_PID=""
  trap abort_gates EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  kube_ns create configmap "$job" --from-file="$run_files"
  sed "s|__JOB_NAME__|$job|g" "$KIND_DIR/gates-job.yaml" | kube create -f -

  local pod="" collected=0 logs_pid=""
  # The gates container starts after the init container finished the copy.
  if wait_for_gates_container "$job" && require_unchanged_checkout "$recorded_head"; then
    pod="$(pod_field "$job" .metadata.name)"
    # The follower must not hold the lock after a hard kill of this script.
    { kube_ns logs --follow "$pod" --container gates | tee "$log_dir/stream.log"; } 9>&- &
    logs_pid=$!
    GATES_LOGS_PID="$logs_pid"
    if wait_for_results "$pod" "$job" &&
      kube_ns cp --container gates "$pod:/work/logs" "$log_dir/steps"; then
      collected=1
      kube_ns exec "$pod" --container gates -- touch /work/logs/collected
    fi
  fi

  local status=0
  if [ "$collected" -eq 1 ]; then
    wait_for_job_result "$job" || status=1
  else
    status=1
    echo "stratos-kind: no complete result from $job; see $log_dir" >&2
    kube_ns describe job "$job" >"$log_dir/job-describe.txt" || true
    kube_ns describe pods --selector "job-name=$job" >"$log_dir/pod-describe.txt" || true
    kube_ns logs "job/$job" --all-containers >"$log_dir/pod.log" 2>&1 || true
    # Deleting the Job ends the log stream of a pod that never finished. Wait
    # for the pod to stop, so that it creates no database after the leak check.
    kube_ns delete job "$job" --ignore-not-found --cascade=foreground
  fi
  [ -z "$logs_pid" ] || wait "$logs_pid" || true
  kube_ns get job "$job" --ignore-not-found --output yaml >"$log_dir/job.yaml" || true
  kube_ns delete configmap "$job" --ignore-not-found
  list_databases >"$log_dir/databases-after.txt"
  drop_leaked_databases "$log_dir" || status=1
  trap - EXIT INT TERM HUP

  if [ -f "$log_dir/steps/summary.txt" ]; then
    echo "--- $job"
    cat "$log_dir/steps/summary.txt"
  fi
  echo "gates exit $status; logs in $log_dir"
  return "$status"
}

down() {
  take_gates_lock
  if cluster_exists; then
    require_owned_cluster
    kind delete cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG_FILE"
  else
    echo "cluster $CLUSTER does not exist"
  fi
  if podman network exists "$NETWORK" &&
    [ "$(podman network inspect --format '{{.ID}}' "$NETWORK")" = "$(recorded network-id)" ]; then
    podman network rm "$NETWORK"
  fi
  rm -f "$STATE_DIR/node-id" "$STATE_DIR/network-id" "$STATE_DIR/checkout" \
    "$STATE_DIR/cluster.yaml" "$STATE_DIR/podman-storage" \
    "$KUBECONFIG_FILE"
}

[ "$#" -eq 1 ] || die "usage: $0 up|gates|down"
require_tools
require_own_state_dir
require_recorded_storage
case "$1" in
  up) up ;;
  gates) gates ;;
  down) down ;;
  *) die "usage: $0 up|gates|down" ;;
esac
