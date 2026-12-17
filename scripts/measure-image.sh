#!/usr/bin/env bash
# 2つのイメージで、Codex と Antigravity を使わない人の起動を比べる（docs/09）。Docker だけで動き、Cloudflare にも Anthropic にも触らない。
#   scripts/measure-image.sh <前のイメージ> <後のイメージ> [回数]
# 前、後、後（Codex と Antigravity を有効のまま）を、この順に回数だけ交互に起こす。1試行1行の JSON を出す。
# open は start-t3.sh を呼んでから t3 が 200 を返すまで、mem と rss は開いて30秒後、save は動いたままの保存の大きさ
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
BEFORE=$1 AFTER=$2 N=${3:-5}
SCRIPT=$(bun -e 'import { T3_DEFAULTS_SCRIPT } from "./lib/t3-settings"; process.stdout.write(T3_DEFAULTS_SCRIPT)')
C=""
on_exit '[ -n "$C" ] && docker rm -f "$C" >/dev/null 2>&1 || true'

one() { # <ラベル> <イメージ> <Yonabe の既定を書くか>
  C="yonabe-measure-$$-$RANDOM"
  docker run -d --platform linux/amd64 --name "$C" "$2" >/dev/null
  docker exec -u 0 "$C" sh -c 'mkdir -p /etc/cloudflare/certs && touch /etc/cloudflare/certs/cloudflare-containers-ca.crt'
  docker exec "$C" mkdir -p /tmp/agent-cloud
  if [ "$3" = yes ]; then
    docker exec -e YONABE_T3_DEFAULTS_SCRIPT="$SCRIPT" "$C" node -e 'eval(process.env.YONABE_T3_DEFAULTS_SCRIPT)' /home/node/.t3/userdata/settings.json claude-opus-5-5 "" >/dev/null
  fi
  local open
  open=$(docker exec "$C" sh -c 't0=$(date +%s%N); /opt/agent-cloud/start-t3.sh >/dev/null; i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 1500 ] && exit 1; sleep 0.1; done; echo $(( ($(date +%s%N) - t0) / 1000000 ))') || open=null
  sleep 30
  local m codex save
  m=$(docker exec "$C" node /opt/agent-cloud/state.mjs metrics | node -e 'const m=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(JSON.stringify({memMiB:Math.round(m.memCurrent/2**20),rssMiB:Math.round(m.rssTotal/2**20),procs:m.top.map((p)=>p.comm).filter((c)=>/codex|agy|antigravity/.test(c))}))')
  codex=$(docker exec "$C" sh -c 'du -sk /home/node/.codex 2>/dev/null | cut -f1 || echo 0')
  save=$(docker exec -e AGENT_CLOUD_BACKUP_KEY="$(openssl rand -base64 32)" "$C" node /opt/agent-cloud/state.mjs save --live | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).size)')
  docker rm -f "$C" >/dev/null; C=""
  echo "{\"side\":\"$1\",\"openMs\":$open,\"codexKiB\":${codex:-0},\"saveBytes\":$save,\"metrics\":$m}"
}

for i in $(seq "$N"); do
  one before "$BEFORE" yes
  one after "$AFTER" yes
  one after-enabled "$AFTER" no
done
finish
