#!/usr/bin/env bash
# 本物の t3 にターンを1本流し、container/state.mjs turns が、そのターンの終わりの時刻を latestTurnAt に返すことを確かめる（#72、docs/10 の「放っておかれて止まるまでの時間」）。
# t3 の版を上げるときに流す。T3 Code が orchestration_v2_projection_runs の completed_at を変えると、時刻が返らなくなり、見回りの間の短いターンを数えなくなる。
# モデルは偽の Messages API（scripts/fake-model.ts）なので、鍵は要らず、課金もされない。
#   scripts/turn-time-check.sh <イメージ>
# Docker が要る。起こしたものは、終わったときに自分の分だけ消す。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
IMAGE="${1:?イメージ}"; C="action-turn-time-$$"; W=$(mktemp -d); MODEL_PID=
on_exit '[ -z "$MODEL_PID" ] || kill "$MODEL_PID" 2>/dev/null || true; docker rm -f "$C" >/dev/null 2>&1 || true; rm -rf "$W"'
fail() { echo "FAIL: $*" >&2; exit 1; }

PORT=$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)')
bun scripts/fake-model.ts "$PORT" 1 >"$W/model.log" 2>&1 &
MODEL_PID=$!; disown
for _ in $(seq 40); do grep -qs ready "$W/model.log" && break; sleep 0.25; done
grep -qs ready "$W/model.log" || fail "偽のモデルが起きない"

docker run -d --platform linux/amd64 --memory 4g --name "$C" -e ANTHROPIC_BASE_URL="http://host.docker.internal:$PORT" -e ANTHROPIC_API_KEY=fake -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$IMAGE" >/dev/null
docker exec -u root "$C" sh -c 'mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt'
docker exec "$C" /opt/agent-cloud/start-t3.sh >/dev/null
docker exec "$C" sh -c 'i=0; until curl -sf -o /dev/null http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.5; done' || fail "t3 が起きない"

clock() { docker exec "$C" node -e 'console.log(Date.now())'; }
turns() { docker exec "$C" node /opt/agent-cloud/state.mjs turns; }
echo "ターンの前: $(turns)"
docker exec "$C" sh -c 'mkdir -p /home/node/work/demo && t3 project add /home/node/work/demo' >/dev/null
BEFORE=$(clock)
echo "hello" | docker exec -i "$C" t3 thread start /home/node/work/demo - --title "turn time" --provider claudeAgent --model claude-haiku-5-5 --wait --json >"$W/thread.json" || fail "ターンが終わらない: $(cat "$W/thread.json")"
for _ in $(seq 20); do [ "$(turns | jq .active)" = 0 ] && break; sleep 0.5; done
AFTER=$(clock)
T=$(turns)
echo "ターンの後: $T"
DB=$(docker exec "$C" node -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync("/home/node/.t3/userdata/statev2.sqlite", { readOnly: true }); const rows = db.prepare("SELECT status, requested_at, completed_at FROM orchestration_v2_projection_runs").all(); console.log(JSON.stringify({ rows, newest: Math.max(...rows.map((r) => Date.parse(r.completed_at ?? r.requested_at))) }))')
echo "t3 の記録: $DB"

bad=0
check() { if [ "$2" = true ]; then echo "ok   $1"; else echo "NG   $1"; bad=1; fi; }
check "動いているターンが0" "$(jq '.active == 0' <<<"$T")"
check "終わったターンが記録にあり、completed_at が入っている" "$(jq 'any(.rows[]; .status == "completed" and .completed_at != null)' <<<"$DB")"
check "latestTurnAt が、ターンを送る前と終わった後のコンテナの時刻の間にある" "$(jq --argjson b "$BEFORE" --argjson a "$AFTER" '(.latestTurnAt | type) == "number" and .latestTurnAt >= $b and .latestTurnAt <= $a' <<<"$T")"
check "latestTurnAt が、記録の一番新しい依頼か終わりの時刻と同じ" "$(jq --argjson db "$DB" '.latestTurnAt == $db.newest' <<<"$T")"
finish "$bad"
