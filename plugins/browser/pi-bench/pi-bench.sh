#!/usr/bin/env bash
# Familiar browser spike, experiment E7: startup, memory and rendering cost of
# the browser container on a Raspberry Pi (or any docker host).
#
# Needs only docker. Run from the bundle folder (made by make-bundle.sh):
#   ./pi-bench.sh            # loads familiar-browser-arm64.tar.gz if needed
# Writes pi-bench-result.txt next to this script; send that file back.
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
IMAGE="${BENCH_IMAGE:-familiar-browser:spike-arm64}"
NODE_IMAGE="node:24-slim@sha256:242549cd46785b480c832479a730f4f2a20865d61ea2e404fdb2a5c3d3b73ecf"
NET="familiar-browser-bench"
PREFIX="familiar-browser-bench"
WORK="${DIR}/work"
RESULT="${DIR}/pi-bench-result.txt"
NO_SANDBOX=0
RUNS="${BENCH_RUNS:-5}"

log() {
    printf '%s\n' "$*" | tee -a "${RESULT}"
}

now_ms() {
    date +%s%3N
}

cleanup() {
    docker ps -aq --filter "name=${PREFIX}" | xargs -r docker rm -f >/dev/null 2>&1 || true
    docker network rm "${NET}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Whether Chromium's DevTools endpoint answers on <port> inside <container>
# (cdp-ready ships in the image).
is_cdp_ready() {
    docker exec "$1" cdp-ready "$2" >/dev/null 2>&1
}

# Poll until CDP answers; prints elapsed ms since <start_ms> or "timeout".
wait_cdp() {
    local container="$1" port="$2" start="$3" deadline
    deadline=$(( $(now_ms) + 90000 ))
    while [ "$(now_ms)" -lt "${deadline}" ]; do
        if is_cdp_ready "${container}" "${port}"; then
            echo $(( $(now_ms) - start ))
            return 0
        fi
        if [ "$(docker inspect -f '{{.State.Running}}' "${container}" 2>/dev/null)" != "true" ]; then
            echo "exited"
            return 0
        fi
        sleep 0.1
    done
    echo "timeout"
}

# Start a browser container; prints nothing, returns docker's exit code.
start_browser() {
    local name="$1" profile="$2"
    mkdir -p "${profile}" "${WORK}/downloads"
    docker run -d --name "${name}" --network "${NET}" --shm-size=1g \
        --security-opt "seccomp=${DIR}/seccomp-chromium.json" \
        --user "$(id -u):$(id -g)" \
        -v "${profile}:/profile" -v "${WORK}/downloads:/downloads" \
        -e SCREEN_WIDTH=1440 -e SCREEN_HEIGHT=900 -e BROWSER_LOCALE=de-DE \
        -e "BROWSER_NO_SANDBOX=${NO_SANDBOX}" \
        "${IMAGE}" >/dev/null
}

# Memory and CPU of a container. Without the memory cgroup (Raspberry Pi OS
# default: no cgroup_enable=memory) docker stats reports 0B; then the summed
# anon+shmem PSS of the container's processes is reported instead.
mem_cpu() {
    local stats pss
    stats=$(docker stats --no-stream --format '{{.MemUsage}} cpu={{.CPUPerc}}' "$1")
    case "${stats}" in
        0B*)
            # Anon + shmem PSS matches docker's figure (file-backed pages are
            # the shared Chromium binary in the page cache).
            pss=$(docker exec "$1" sh -c 'cat /proc/[0-9]*/smaps_rollup 2>/dev/null' | awk '/^Pss_Anon:/ || /^Pss_Shmem:/ {s += $2} END {printf "%.0f", s / 1024}')
            echo "${stats} (no memory cgroup; anon+shmem PSS: ${pss} MiB)"
            ;;
        *) echo "${stats}" ;;
    esac
}

: > "${RESULT}"
log "# Familiar browser bench $(date -Iseconds)"
log "host: $(tr -d '\0' < /proc/device-tree/model 2>/dev/null || uname -m)"
log "kernel: $(uname -r), cpus: $(nproc), mem: $(awk '/MemTotal/ {printf "%.1f GiB", $2/1048576}' /proc/meminfo)"
log "docker: $(docker version --format '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}')"
log "userns: max_user_namespaces=$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo n/a) unprivileged_userns_clone=$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo n/a)"
if command -v vcgencmd >/dev/null 2>&1; then
    log "throttled: $(vcgencmd get_throttled), temp: $(vcgencmd measure_temp)"
fi

if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
    log "loading ${IMAGE} from familiar-browser-arm64.tar.gz …"
    gunzip -c "${DIR}/familiar-browser-arm64.tar.gz" | docker load >/dev/null
fi
docker pull -q "${NODE_IMAGE}" >/dev/null
cleanup
docker network create "${NET}" >/dev/null
rm -rf "${WORK}"
mkdir -p "${WORK}"

# BENCH_ONLY=mem: only the memory measurements (sections B and C).
if [ "${BENCH_ONLY:-}" = "mem" ]; then
    RUNS=0
fi

# docker exec overhead (every readiness probe pays it once).
exec_ms=()
start_browser "${PREFIX}-probe" "${WORK}/profile-probe"
for _ in 1 2 3 4 5; do
    t=$(now_ms)
    docker exec "${PREFIX}-probe" true
    exec_ms+=( $(( $(now_ms) - t )) )
done
first=$(wait_cdp "${PREFIX}-probe" 9222 "$(now_ms)")
if [ "${first}" = "exited" ] || [ "${first}" = "timeout" ]; then
    log "sandboxed start failed (${first}); container log:"
    docker logs --tail 15 "${PREFIX}-probe" 2>&1 | tee -a "${RESULT}"
    log "retrying with BROWSER_NO_SANDBOX=1 (measurements below are WITHOUT the Chromium sandbox)"
    NO_SANDBOX=1
fi
docker rm -f "${PREFIX}-probe" >/dev/null
log "chromium sandbox: $([ "${NO_SANDBOX}" = 1 ] && echo "OFF (failed with seccomp profile)" || echo "on")"
log "docker exec overhead ms: ${exec_ms[*]}"

log ""
log "## A. New container per run (cold start → CDP ready, ms)"
fresh=()
for i in $(seq 1 "${RUNS}"); do
    rm -rf "${WORK}/profile-a"
    t=$(now_ms)
    start_browser "${PREFIX}-a${i}" "${WORK}/profile-a"
    fresh+=( "$(wait_cdp "${PREFIX}-a${i}" 9222 "${t}")" )
    docker rm -f "${PREFIX}-a${i}" >/dev/null
done
log "fresh profile: ${fresh[*]}"
warm=()
for i in $(seq 1 "${RUNS}"); do
    t=$(now_ms)
    start_browser "${PREFIX}-w${i}" "${WORK}/profile-a"
    warm+=( "$(wait_cdp "${PREFIX}-w${i}" 9222 "${t}")" )
    docker rm -f "${PREFIX}-w${i}" >/dev/null
done
log "existing profile: ${warm[*]}"

log ""
log "## B. Long-running container, extra Chromium per profile (start → CDP ready, ms)"
start_browser "${PREFIX}-main" "${WORK}/profile-main"
wait_cdp "${PREFIX}-main" 9222 "$(now_ms)" >/dev/null
sleep 10
log "main container idle (1 chromium): $(mem_cpu "${PREFIX}-main")"
extra=()
sandbox_arg=""
if [ "${NO_SANDBOX}" = 1 ]; then
    sandbox_arg="--no-sandbox"
fi
for i in 1 2 3; do
    port=$((9222 + i))
    t=$(now_ms)
    # shellcheck disable=SC2086 # sandbox_arg is empty or one flag
    docker exec -d -e DISPLAY=:99 "${PREFIX}-main" chromium \
        --user-data-dir="/tmp/profile-b${i}" \
        --remote-debugging-address=127.0.0.1 --remote-debugging-port="${port}" \
        --remote-allow-origins=chrome-extension://bfblecmobljdkdgcacaknjddhcajojcc \
        --enable-unsafe-extension-debugging \
        --disable-features=DisableLoadExtensionCommandLineSwitch,Translate,OptimizationHints,MediaRouter \
        --load-extension=/opt/extensions/stagehand,/opt/extensions/consent-o-matic \
        --no-first-run --no-default-browser-check --password-store=basic --disable-dev-shm-usage \
        --disable-background-networking --disable-component-update \
        --window-size=1440,900 --use-angle=swiftshader --enable-unsafe-swiftshader \
        ${sandbox_arg} about:blank
    extra+=( "$(wait_cdp "${PREFIX}-main" "${port}" "${t}")" )
done
log "extra chromium start: ${extra[*]}"
sleep 10
log "main container idle (4 chromium): $(mem_cpu "${PREFIX}-main")"
docker rm -f "${PREFIX}-main" >/dev/null

log ""
log "## C. Page loads, screencast, CDP latency (one fresh container)"
start_browser "${PREFIX}-page" "${WORK}/profile-page"
wait_cdp "${PREFIX}-page" 9222 "$(now_ms)" >/dev/null
sleep 10
log "idle before pages: $(mem_cpu "${PREFIX}-page")"
bench=$(docker run --rm --network "container:${PREFIX}-page" -v "${DIR}/bench.mjs:/bench.mjs:ro" "${NODE_IMAGE}" node /bench.mjs page-bench 9222 || true)
log "page-bench: ${bench}"
log "after pages: $(mem_cpu "${PREFIX}-page")"
sleep 10
log "idle after pages: $(mem_cpu "${PREFIX}-page")"
docker rm -f "${PREFIX}-page" >/dev/null
rm -rf "${WORK}"

log ""
log "done — please send ${RESULT}"
