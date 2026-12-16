#!/usr/bin/env bash
# #4 の試作。t3 serve のコンテナを2台（a と b）、偽の Messages API、振り分けの中継を手元で立てる。Cloudflare にも Anthropic にも触らない
#   scripts/spike-4/up.sh <証拠の置き場>      立てる。中継は http://localhost:5391、a.localhost:5391、b.localhost:5391
#   scripts/spike-4/up.sh <証拠の置き場> down  自分が立てたものだけを消す
# 中継の決め方は SPIKE_INJECT（1 で環境の id を WebSocket と fetch に付けるスクリプトを足す）と SPIKE_PASSTHRU（ホスト名で選んだときに認証を付け替えない台の名前）で変える
set -euo pipefail
cd "$(dirname "$0")/../.."
E="${1:?証拠の置き場}"
IMAGE="${SPIKE_IMAGE:-yonabe:i4}"
ROUTER_PORT="${SPIKE_ROUTER_PORT:-5391}" FAKE_PORT="${SPIKE_FAKE_PORT:-37850}"
PORT_a="${SPIKE_PORT_A:-37841}" PORT_b="${SPIKE_PORT_B:-37842}"
port_of() { if [ "$1" = a ]; then echo "$PORT_a"; else echo "$PORT_b"; fi; }
mkdir -p "$E"

if [ "${2:-}" = down ]; then
  for f in router fake; do
    if [ -f "$E/$f.pid" ]; then kill "$(cat "$E/$f.pid")" 2>/dev/null || true; rm -f "$E/$f.pid"; fi
  done
  docker rm -f yonabe-spike4-a yonabe-spike4-b >/dev/null 2>&1 || true
  rm -f "$E"/bearer-*.txt "$E"/pair-*.json
  exit 0
fi

for p in "$ROUTER_PORT" "$FAKE_PORT" "$PORT_a" "$PORT_b"; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $p is in use" >&2; exit 1; fi
done
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker build --platform linux/amd64 -q -t "$IMAGE" container >/dev/null

nohup bun scripts/spike-4/fake-anthropic.ts "$FAKE_PORT" >"$E/fake-anthropic.log" 2>&1 &
echo $! >"$E/fake.pid"

for n in a b; do
  C="yonabe-spike4-$n"
  docker run -d --platform linux/amd64 --memory 4g --name "$C" -p "127.0.0.1:$(port_of $n):3780" \
    -e ANTHROPIC_BASE_URL="http://host.docker.internal:$FAKE_PORT" -e ANTHROPIC_API_KEY=sk-ant-spike-fake -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$IMAGE" >/dev/null
  docker exec -u root "$C" sh -c 'mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt'
  docker exec "$C" /opt/agent-cloud/start-t3.sh >/dev/null
done
for n in a b; do
  C="yonabe-spike4-$n"
  i=0; until curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:$(port_of $n)/"; do i=$((i+1)); [ $i -gt 120 ] && { echo "t3 in $C did not start" >&2; exit 1; }; sleep 1; done
  (umask 077; docker exec "$C" t3 auth session issue --token-only --ttl 1d --label spike4 >"$E/bearer-$n.txt")
  docker exec "$C" t3 project add /home/node/work/demo >/dev/null
  echo "hello from container $n" | docker exec -i "$C" t3 thread start /home/node/work/demo - --title "spike-$n" --provider claudeAgent --model claude-haiku-5-5 --wait --json >"$E/thread-$n.json"
done

SPIKE_TARGETS="a=$PORT_a:$E/bearer-a.txt,b=$PORT_b:$E/bearer-b.txt" SPIKE_LOG="$E/router.jsonl" \
  nohup bun scripts/spike-4/router.ts "$ROUTER_PORT" >"$E/router.log" 2>&1 &
echo $! >"$E/router.pid"
sleep 2
cat "$E/router.log"
for n in a b; do echo "$n: $(jq -r .threadId "$E/thread-$n.json")"; done
