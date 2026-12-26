#!/usr/bin/env bash
# 本物の t3 で、動かない会話が自動で Settled になったときと、その会話に続きを送ったときに、MCP が返す settled、settledAt、updatedAt を確かめる（#5、docs/05 の「worktree の片付け」）。
# t3 の版を上げるときに流す。lib/history.ts の idleSince は、Settled の間の settledAt を最後に動いた時刻として読む。
# T3 Code が settledAt の意味を変えるか、続きを送っても Settled を外さなくなると、動いている会話の worktree を早く片付ける。
# 時計は libfaketime で、t3 とその子のプロセスだけ 8日進める。コンテナと手元の時計は変えない。libfaketime は apt で入れるので、ネットワークが要る。
# モデルは偽の Messages API（scripts/fake-model.ts）なので、鍵は要らず、課金もされない。
#   scripts/settled-check.sh <イメージ>
# Docker が要る。起こしたものは、終わったときに自分の分だけ消す。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
IMAGE="${1:?イメージ}"; C="action-settled-$$"; W=$(mktemp -d); MODEL_PID=
on_exit '[ -z "$MODEL_PID" ] || kill "$MODEL_PID" 2>/dev/null || true; docker rm -f "$C" >/dev/null 2>&1 || true; rm -rf "$W"'
fail() { echo "FAIL: $*" >&2; exit 1; }

PORT=$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)')
bun scripts/fake-model.ts "$PORT" 1 >"$W/model.log" 2>&1 &
MODEL_PID=$!; disown
for _ in $(seq 40); do grep -qs ready "$W/model.log" && break; sleep 0.25; done
grep -qs ready "$W/model.log" || fail "偽のモデルが起きない"

docker run -d --platform linux/amd64 --memory 4g --name "$C" -e ANTHROPIC_BASE_URL="http://host.docker.internal:$PORT" -e ANTHROPIC_API_KEY=fake -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$IMAGE" >/dev/null
docker exec -u root "$C" sh -c 'mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt; apt-get update -qq >/dev/null 2>&1; apt-get install -y -qq libfaketime >/dev/null 2>&1' || fail "libfaketime を入れられない"
LIB=$(docker exec "$C" sh -c 'ls /usr/lib/*/faketime/libfaketime.so.1')
start() {
  docker exec "$@" "$C" /opt/agent-cloud/start-t3.sh >/dev/null
  docker exec "$C" sh -c 'i=0; until curl -sf -o /dev/null http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.5; done' || fail "t3 が起きない"
}
# lib/container.ts の mcpTool と同じ形で呼ぶ。出すのは、数え方に使う欄だけ
mcp() {
  docker exec -i -e T="$TOKEN" -e TOOL="$1" -e ARGS="$2" "$C" node --input-type=module - <<'JS'
const post = async (body, session) => {
  const r = await fetch("http://localhost:3780/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.T}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(session ? { "mcp-session-id": session } : {}) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { session: r.headers.get("mcp-session-id"), msg: JSON.parse(text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5)) };
};
const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "action", version: "1" } } });
const { msg } = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: process.env.TOOL, arguments: JSON.parse(process.env.ARGS) } }, init.session ?? undefined);
const t = msg.result?.structuredContent?.threads?.[0] ?? msg.result?.structuredContent?.thread ?? {};
console.log(JSON.stringify({ status: t.status ?? null, settled: t.settled ?? null, settledAt: t.settledAt ?? null, updatedAt: t.updatedAt ?? null }));
JS
}
listed() { mcp t3_thread_list '{"allProjects":true,"limit":1000}'; }
head_() { mcp t3_thread_read "{\"threadId\":\"$THREAD\",\"limit\":1,\"runLimit\":1}"; }

start
docker exec "$C" sh -c 'mkdir -p /home/node/work/demo && t3 project add /home/node/work/demo' >/dev/null
echo "hello" | docker exec -i "$C" t3 thread start /home/node/work/demo - --title "settled" --provider claudeAgent --model claude-haiku-5-5 --wait --json >"$W/thread.json" || fail "ターンが終わらない: $(cat "$W/thread.json")"
THREAD=$(tail -1 "$W/thread.json" | jq -r .threadId)
TOKEN=$(docker exec "$C" t3 auth session issue --subject mcp-client --scope orchestration:read --ttl 30d --label action-runs --token-only | tr -d '\r\n')
FIRST=$(listed)
echo "始めた後: $FIRST"

docker exec "$C" /opt/agent-cloud/stop-t3.sh >/dev/null
start -e LD_PRELOAD="$LIB" -e FAKETIME=+8d -e DONT_FAKE_MONOTONIC=1
for _ in $(seq 120); do SETTLED=$(listed); [ "$(jq .settled <<<"$SETTLED")" = true ] && break; sleep 1; done
echo "8日後の一覧: $SETTLED"
SETTLED_HEAD=$(head_)
echo "8日後の read: $SETTLED_HEAD"

docker exec "$C" t3 thread send "$THREAD" "again" --json >/dev/null || fail "続きを送れない"
for _ in $(seq 120); do RESUMED=$(listed); [ "$(jq -r '"\(.settled) \(.status)"' <<<"$RESUMED")" = "false completed" ] && break; sleep 1; done
echo "続きの後の一覧: $RESUMED"
RESUMED_HEAD=$(head_)
echo "続きの後の read: $RESUMED_HEAD"

bad=0
check() { if [ "$2" = true ]; then echo "ok   $1"; else echo "NG   $1"; bad=1; fi; }
ms='def ms: sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601;'
check "始めた後は Settled でなく、settledAt が無い" "$(jq '.settled == false and .settledAt == null' <<<"$FIRST")"
check "8日後に、一覧と read の両方で Settled になる" "$(jq -n --argjson a "$SETTLED" --argjson b "$SETTLED_HEAD" '$a.settled == true and $b.settled == true and $a.settledAt == $b.settledAt')"
check "settledAt は、Settled になる前の updatedAt（最後に動いた時刻）から60秒以内にある" "$(jq -n --argjson a "$FIRST" --argjson b "$SETTLED" "$ms"'try ((($b.settledAt | ms) - ($a.updatedAt | ms)) | fabs <= 60) catch false')"
check "updatedAt は、Settled になったときに7日以上進む" "$(jq -n --argjson a "$FIRST" --argjson b "$SETTLED" "$ms"'(($b.updatedAt | ms) - ($a.updatedAt | ms)) >= 7 * 86400')"
check "続きを送ると、一覧と read の両方で Settled が外れ、settledAt が無くなる" "$(jq -n --argjson a "$RESUMED" --argjson b "$RESUMED_HEAD" '$a.settled == false and $a.settledAt == null and $b.settled == false and $b.settledAt == null')"
finish "$bad"
