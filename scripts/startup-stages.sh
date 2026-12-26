#!/usr/bin/env bash
# 退避の大きさを変えて、起動の段ごとの時間を手元の Docker で測る（#3）。Cloudflare にも Anthropic にも触らない。
# 本番の起動（lib/lifecycle.ts の boot）と同じ順に、Worker の exec の形（scripts/prod-shape.sh）で流す。
#   scripts/startup-stages.sh prepare <置き場>                   退避を作る（small、projects、elsewhere）
#   scripts/startup-stages.sh with-project <置き場>              small、projects、elsewhere に t3 のプロジェクトを足した small-p、projects-p、elsewhere-p を作る
#   scripts/startup-stages.sh prepare-db <置き場>                small から、t3 のスレッドを偽のモデル（scripts/fake-model.ts）で作った退避 db を作る
#   scripts/startup-stages.sh trial <置き場> <腕> <cpus|0>        1試行。1行の JSON を出す
#   scripts/startup-stages.sh rounds <置き場> <回数> <cpus|0> <腕>...   腕を交互に回す。1巡の間 /tmp/yonabe-docker.lock を取る
# 腕: small（0.6MB 前後）、projects（合成の会話300件を ~/.claude/projects に置く）、
#     settle（projects を戻した後に sync して30秒置いてから t3 を立てる。settle-p は projects-p を使う）、elsewhere（同じ300件を ~/work/blob に置く）、
#     db（small に t3 のスレッドを DB_THREADS 本、返事 DB_REPLY_KB ずつで足し、~/.claude/projects は空に戻す）
# cpus は docker の --cpus。0 なら絞らない。本番の standard-1 は 1/2 vCPU
# UI=1 なら、ready の後に scripts/routing-relay.ts を挟んで agent-browser で t3 の画面を開き、ボタンが出るまで（scripts/cloud.sh start と同じ印）と、
# ボタンの数が1秒変わらなくなるまでを測る
# LOAD_MAX を渡すと、巡を始める前に、この機械の1分の load average がその値を下回るまで待つ。値は1回ごとに始めと終わりを残す
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/prod-shape.sh
. scripts/on-exit.sh
IMAGE="${IMAGE:-action:i3}"
CLEAN=""
on_exit '[ -z "${RELAY:-}" ] || kill "$RELAY" 2>/dev/null; [ -z "$CLEAN" ] || docker rm -f "$CLEAN" >/dev/null 2>&1 || true'
load1() { sysctl -n vm.loadavg | tr -d '{}' | awk '{print $1}'; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f\n", time'; }
ms() { perl -e "printf '%d', ($2 - $1) * 1000"; }
cg() { docker exec -u root "$1" sh -c 'awk "/^usage_usec|^throttled_usec/{print \$2}" /sys/fs/cgroup/cpu.stat | tr "\n" " "; awk "{for(i=2;i<=NF;i++){split(\$i,a,\"=\"); if(a[1]==\"rbytes\")r+=a[2]; if(a[1]==\"wbytes\")w+=a[2]}} END{print r+0, w+0}" /sys/fs/cgroup/io.stat'; }
tree_io() { docker exec -u root "$1" sh -c 'for p in /proc/[0-9]*; do [ "$(stat -c %U $p 2>/dev/null)" = node ] && cat $p/io 2>/dev/null; done | awk "/^rchar/{r+=\$2} /^read_bytes/{b+=\$2} END{print r+0, b+0}"'; }
up() { docker run -d --platform linux/amd64 "${PROD_RUN[@]}" --memory 4g ${2:+--cpus "$2"} ${UI:+-p 127.0.0.1::3780} --name "$1" "$IMAGE" >/dev/null; worker_exec none "$1" mkdir -p /tmp/agent-cloud; }
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
AB_SESSION=action-i3-ui
js() { printf '%s' "$1" | agent-browser --session "$AB_SESSION" eval --stdin 2>/dev/null; }
until_js() { local i; for ((i = 0; i < 600; i++)); do [ "$(js "!!($1)")" = true ] && return 0; sleep 0.1; done; return 1; }
RELAY=""
ui_open() {
  local c=$1 out=$2 port t0 tb te
  port=$(free_port)
  bun scripts/routing-relay.ts "$port" "$(free_port)" "$out/relay-$$.jsonl" "a=$(docker port "$c" 3780/tcp | head -1 | sed 's/.*://'):$out/bearer" >"$out/relay-$$.log" 2>&1 &
  RELAY=$!
  for _ in $(seq 40); do grep -qs ready "$out/relay-$$.log" && break; sleep 0.25; done
  agent-browser --session "$AB_SESSION" open about:blank >/dev/null 2>&1
  t0=$(now)
  js "location.href='http://localhost:$port/';1" >/dev/null
  local n last same=0 i result="null null null"
  if until_js "location.port==='$port' && document.querySelectorAll('button').length>0"; then
    tb=$(now)
    last=$(js "document.querySelectorAll('button').length"); te=$tb
    for ((i = 0; i < 600 && same < 10; i++)); do
      sleep 0.1; n=$(js "document.querySelectorAll('button').length")
      if [ "$n" = "$last" ]; then same=$((same + 1)); else same=0; last=$n; te=$(now); fi
    done
    result="$(ms "$t0" "$tb") $(ms "$t0" "$te") $last"
  fi
  mkdir -p "$out/shots"; agent-browser --session "$AB_SESSION" screenshot "$out/shots/$3-$(date +%H%M%S).png" >/dev/null 2>&1 || true
  kill "$RELAY" 2>/dev/null; RELAY=""; rm -f "$out/relay-$$.jsonl" "$out/relay-$$.log"
  echo "$result"
}
start_t3() { worker_exec none "$1" sh -c 'exec env -i PATH="$PATH" /opt/agent-cloud/start-t3.sh' >/dev/null; }
wait_t3() { docker exec "$1" sh -c 'i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 600 ] && exit 1; sleep 0.2; done'; }

save_as() {
  local c=$1 key=$2 out=$3 name=$4
  worker_exec values "$c" /opt/agent-cloud/stop-t3.sh >/dev/null 2>&1 || true
  worker_exec values -e AGENT_CLOUD_BACKUP_KEY="$key" "$c" node /opt/agent-cloud/state.mjs save >/dev/null
  docker cp "$c:/tmp/agent-cloud/save.bin" "$out/$name.bin" >/dev/null
  docker exec "$c" sh -c 'du -sk ~/.claude ~/.t3/userdata ~/work 2>/dev/null' | tr '\n' ' ' >"$out/$name.du"
  echo "$name $(wc -c <"$out/$name.bin" | tr -d ' ')B $(cat "$out/$name.du")"
}

prepare() {
  local out=$1 c="action-i3-prep-$$" key
  mkdir -p "$out"
  key=$(openssl rand -base64 32); printf '%s\n' "$key" >"$out/key"
  CLEAN=$c
  up "$c" ""
  start_t3 "$c"; wait_t3 "$c"
  worker_exec t3Token "$c" t3 auth session issue --token-only --ttl 30d --label agent-cloud-worker | tr -d '\r\n' >"$out/bearer"
  save_as "$c" "$key" "$out" small
  docker cp scripts/gen-history.mjs "$c:/tmp/gen-history.mjs" >/dev/null
  docker exec "$c" node /tmp/gen-history.mjs 300 1000 >/dev/null
  save_as "$c" "$key" "$out" projects
  docker exec "$c" sh -c 'mkdir -p ~/work/blob && mv ~/.claude/projects/-home-node-synthetic-* ~/work/blob/'
  save_as "$c" "$key" "$out" elsewhere
}

with_project() {
  local out=$1 c="action-i3-proj-$$" key name
  key=$(cat "$out/key")
  for name in small projects elsewhere; do
    CLEAN=$c
    up "$c" ""
    docker cp "$out/$name.bin" "$c:/tmp/agent-cloud/restore.bin" >/dev/null
    docker exec -u root "$c" chown node:node /tmp/agent-cloud/restore.bin
    worker_exec values -e AGENT_CLOUD_BACKUP_KEY="$key" "$c" node /opt/agent-cloud/state.mjs restore >/dev/null
    start_t3 "$c"; wait_t3 "$c"
    docker exec "$c" t3 project add /home/node/work/demo >/dev/null
    save_as "$c" "$key" "$out" "$name-p"
    docker rm -f "$c" >/dev/null; CLEAN=""
  done
}

prepare_db() {
  local out=$1 n=${DB_THREADS:-300} kb=${DB_REPLY_KB:-100} c="action-i3-db-$$" key port failed
  key=$(cat "$out/key")
  port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  bun scripts/fake-model.ts "$port" "$kb" >"$out/fake-model.log" 2>&1 &
  MODEL=$!
  on_exit 'kill "$MODEL" 2>/dev/null; [ -z "$CLEAN" ] || docker rm -f "$CLEAN" >/dev/null 2>&1 || true'
  for _ in $(seq 40); do grep -qs ready "$out/fake-model.log" && break; sleep 0.25; done
  CLEAN=$c
  up "$c" ""
  docker cp "$out/small.bin" "$c:/tmp/agent-cloud/restore.bin" >/dev/null
  docker exec -u root "$c" chown node:node /tmp/agent-cloud/restore.bin
  worker_exec values -e AGENT_CLOUD_BACKUP_KEY="$key" "$c" node /opt/agent-cloud/state.mjs restore >/dev/null
  docker exec -e ANTHROPIC_BASE_URL="http://host.docker.internal:$port" -e ANTHROPIC_API_KEY=fake -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$c" /opt/agent-cloud/start-t3.sh >/dev/null
  wait_t3 "$c"
  docker exec "$c" t3 project add /home/node/work/demo >/dev/null
  failed=$(seq "$n" | xargs -P "${DB_PARALLEL:-6}" -I{} sh -c 'echo "turn {}" | docker exec -i "$1" t3 thread start /home/node/work/demo - --title "db {}" --provider claudeAgent --model claude-haiku-5-5 --wait --json >/dev/null 2>&1 || echo x' _ "$c" | grep -c x || true)
  echo "threads=$n failed=$failed"
  [ "$failed" = 0 ] || { echo "スレッドを作れなかったものがある" >&2; return 1; }
  docker exec "$c" sh -c 'rm -rf ~/.claude/projects/*'
  save_as "$c" "$key" "$out" db
}

trial() {
  local out=$1 arm=$2 cpus=$3 c="action-i3-t-$$" bin=$2 loadStart key bearer t0 t1 t1s t2 t3 t4 t5 r a b d s=0 ok=true err="" auth
  bin=${arm/settle/projects}
  loadStart=$(load1)
  key=$(cat "$out/key"); bearer=$(cat "$out/bearer")
  [ "$cpus" = 0 ] && cpus=""
  CLEAN=$c
  up "$c" "$cpus"
  docker cp "$out/$bin.bin" "$c:/tmp/agent-cloud/restore.bin" >/dev/null
  docker exec -u root "$c" chown node:node /tmp/agent-cloud/restore.bin
  a=$(cg "$c")
  t0=$(now)
  r=$(worker_exec values -e AGENT_CLOUD_BACKUP_KEY="$key" "$c" node /opt/agent-cloud/state.mjs restore) || { ok=false; err=restore; }
  t1=$(now); t1s=$t1
  if [ "$bin" != "$arm" ]; then docker exec -u root "$c" sync; s=$(ms "$t1" "$(now)"); sleep 30; t1s=$(now); fi
  b=$(cg "$c")
  worker_exec values -e AGENT_CLOUD_GITHUB='{"default":null,"tokens":[]}' "$c" node /opt/agent-cloud/github.mjs apply >/dev/null || { ok=false; err=github; }
  worker_exec none "$c" node /opt/agent-cloud/repo-env.mjs clear >/dev/null || { ok=false; err=repo-env; }
  docker exec "$c" sh -c 'echo "{}" > /tmp/agent-cloud/runfiles.json'
  worker_exec none "$c" node /opt/agent-cloud/state.mjs runfiles >/dev/null || { ok=false; err=runfiles; }
  t2=$(now)
  start_t3 "$c" || { ok=false; err=start; }
  t3=$(now)
  wait_t3 "$c" || { ok=false; err="wait"; }
  t4=$(now)
  d=$(cg "$c")
  auth=$(docker exec "$c" curl -sf --max-time 30 -H "authorization: Bearer $bearer" http://localhost:3780/api/auth/session || true)
  docker exec "$c" curl -sf --max-time 30 -o /dev/null http://localhost:3780/.well-known/t3/environment || { ok=false; err=environment; }
  t5=$(now)
  jq -e '.authenticated == true' <<<"$auth" >/dev/null 2>&1 || { ok=false; err="${err:-auth}"; }
  read -r uiButtons uiSettled uiCount <<<"$( [ -n "${UI:-}" ] && ui_open "$c" "$out" "$arm" || echo "null null null")"
  read -r ru0 _ _ wb0 <<<"$a"; read -r ru1 th1 rb1 wb1 <<<"$b"; read -r ru2 th2 rb2 wb2 <<<"$d"
  read -r rchar rbytes <<<"$(tree_io "$c")"
  jq -nc --arg arm "$arm" --arg cpus "${cpus:-0}" --argjson ok "$ok" --arg err "$err" --arg at "$(date -u +%FT%TZ)" --arg load "$(load1)" --arg loadStart "$loadStart" \
    --argjson size "$(wc -c <"$out/$bin.bin" | tr -d ' ')" --argjson restore "${r:-null}" \
    --argjson restoreMs "$(ms "$t0" "$t1")" --argjson syncMs "$s" --argjson betweenMs "$(ms "$t1s" "$t2")" --argjson startMs "$(ms "$t2" "$t3")" \
    --argjson upMs "$(ms "$t3" "$t4")" --argjson readyMs "$(ms "$t4" "$t5")" --argjson afterRestoreMs "$(ms "$t1s" "$t4")" \
    --argjson cpuRestore "$(((ru1 - ru0) / 1000))" --argjson cpuAfter "$(((ru2 - ru1) / 1000))" --argjson thrAfter "$(((th2 - th1) / 1000))" \
    --argjson wRestore "$(((wb1 - wb0) / 1048576))" --argjson rAfter "$(((rb2 - rb1) / 1048576))" --argjson wAfter "$(((wb2 - wb1) / 1048576))" \
    --argjson rchar "$((rchar / 1048576))" --argjson treeRead "$((rbytes / 1048576))" --argjson uiButtons "$uiButtons" --argjson uiSettled "$uiSettled" --argjson uiCount "$uiCount" \
    '($betweenMs > 60000 or $readyMs > 60000) as $stall | {arm:$arm,cpus:$cpus,ok:($ok and ($stall|not)),err:(if $stall then "stall" else $err end),at:$at,loadStart:($loadStart|tonumber),load:($load|tonumber),sizeMB:($size/1048576*10|round/10),restoreInnerMs:$restore.ms,
      restoreMs:$restoreMs,syncMs:$syncMs,betweenMs:$betweenMs,startMs:$startMs,upMs:$upMs,afterRestoreMs:$afterRestoreMs,readyMs:$readyMs,uiButtonsMs:$uiButtons,uiSettledMs:$uiSettled,uiButtons:$uiCount,
      cpuMs:{restore:$cpuRestore,afterRestore:$cpuAfter,throttledAfter:$thrAfter},
      ioMiB:{writtenRestore:$wRestore,readAfter:$rAfter,writtenAfter:$wAfter},t3TreeMiB:{rchar:$rchar,readBytes:$treeRead}}'
}

round() {
  local out=$1 cpus=$2 arm
  shift 2
  for arm in "$@"; do "$0" trial "$out" "$arm" "$cpus"; done
}

rounds() {
  local out=$1 n=$2 cpus=$3 i
  shift 3
  for i in $(seq "$n"); do
    [ -z "${LOAD_MAX:-}" ] || until awk -v l="$(load1)" -v m="$LOAD_MAX" 'BEGIN{exit !(l < m)}'; do sleep 30; done
    lockf -k /tmp/yonabe-docker.lock "$0" round "$out" "$cpus" "$@" | jq -c --argjson i "$i" '{i:$i}+.'
  done
}

case "${1:?prepare か with-project か prepare-db か trial か rounds}" in
  prepare) prepare "${2:?置き場}" ;;
  prepare-db) prepare_db "${2:?置き場}" ;;
  with-project) with_project "${2:?置き場}" ;;
  trial) trial "${2:?置き場}" "${3:?腕}" "${4:?cpus}" ;;
  round) shift; round "$@" ;;
  rounds) shift; rounds "$@" ;;
  *) echo "prepare、with-project、prepare-db、trial、rounds のどれか" >&2; exit 2 ;;
esac
finish
