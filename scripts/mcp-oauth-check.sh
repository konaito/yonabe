#!/usr/bin/env bash
# OAuth でログインする MCP のサーバを、画面の「つなぐ」からコンテナの中の道具の呼び出しまで通す（docs/07-mcp-gateway.md）。
# 認可サーバと MCP のサーバは scripts/fake-oauth.ts の偽物で、外のサービスには何も送らない。Claude の鍵は要らない
#
#   scripts/mcp-oauth-check.sh [画像の置き場]
#
# 偽物は https://mcp.127.0.0.1.nip.io（名前は 127.0.0.1 を指す）で動かし、その場で作った証明書を手元の Worker に信じさせる。
# こうすると、公開された https の URL だけを受ける検査を、手元のために緩めずに済む。
# vite、偽物、コンテナ、ブラウザは、終わると自分が起こした分だけを止める。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-}"; [ -z "$OUT" ] || mkdir -p "$OUT"
[ -f .env ] || { echo ".env が無い。AGENT_CLOUD_SECRET と DEV_NO_AUTH=1 を書く（.claude/skills/verify-yonabe/SKILL.md の「手元」）" >&2; exit 2; }
NAME="$(node -e 'try{console.log(require("./yonabe.config.json").name)}catch{console.log("yonabe")}')"
WORK="$(mktemp -d)"
SESSION="mcp-oauth-$$"
free_port() { local p="$1"; while lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; do p=$((p + 1)); done; echo "$p"; }
VITE_PORT="$(free_port 5390)"; FAKE_PORT="$(free_port 5490)"
URL="http://localhost:$VITE_PORT"; FAKE="https://mcp.127.0.0.1.nip.io:$FAKE_PORT"
GW="https://mcp-gateway.internal/oauth-check"
VITE_PID=""; FAKE_PID=""; STARTED=""

ab() { AGENT_BROWSER_PROFILE="$WORK/profile" agent-browser --session "$SESSION" --ignore-https-errors --args "--lang=ja-JP,--accept-lang=ja-JP" "$@"; }
js() { printf '%s' "$1" | ab eval --stdin | jq -r .; }
api() { curl -sS -X "$1" "$URL/yonabe/api/$2" -H "origin: $URL" -H 'content-type: application/json' ${3:+--data-binary "$3"}; }
fake() { if [ -n "${1:-}" ]; then curl -sS --cacert "$WORK/ca.pem" -X POST "$FAKE/control" --data-binary "$1"; else curl -sS --cacert "$WORK/ca.pem" "$FAKE/control"; fi; }
shot() { [ -z "$OUT" ] || ab screenshot "$OUT/$1.png" >/dev/null; }
cleanup() {
  [ -z "$VITE_PID" ] || forget
  if [ -n "$STARTED" ]; then
    api POST stop >/dev/null 2>&1 || true
    for _ in $(seq 60); do [ "$(api GET status 2>/dev/null | jq -r .phase 2>/dev/null)" = stopped ] && break; sleep 2; done
  fi
  ab close >/dev/null 2>&1 || true
  [ -z "$VITE_PID" ] || kill "$VITE_PID" 2>/dev/null || true
  [ -z "$FAKE_PID" ] || kill "$FAKE_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT
bad=0
check() { # <名前> <実際> <期待>
  if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1"; echo "    実際: ${2:0:300}"; echo "    期待: ${3:0:300}"; bad=1; fi
}
until_js() { # <式> [秒]
  local i; for ((i = 0; i < ${2:-20}; i++)); do [ "$(js "String(Boolean($1))" 2>/dev/null)" = true ] && return 0; sleep 1; done
  echo "待っても成り立たない: $1（いまの URL: $(ab get url | cut -d'?' -f1)）" >&2; shot failed; exit 2
}
press() { js "document.querySelector('$1').click(); 'ok'" >/dev/null; }
forget() { api DELETE mcp '{"name":"oauth-check"}' >/dev/null 2>&1 || true; }
server() { api GET mcp | jq -c --arg n "$1" '.servers[]|select(.name==$n)'; }

# workerd は、認証局とサーバを1枚で兼ねた証明書を EkuError で断るので、分けて作る
printf 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:mcp.127.0.0.1.nip.io\nextendedKeyUsage=serverAuth\n' > "$WORK/leaf.cnf"
{
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Yonabe check CA" -keyout "$WORK/ca.key" -out "$WORK/ca.pem"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=mcp.127.0.0.1.nip.io" -keyout "$WORK/key.pem" -out "$WORK/leaf.csr"
  openssl x509 -req -in "$WORK/leaf.csr" -CA "$WORK/ca.pem" -CAkey "$WORK/ca.key" -CAcreateserial -days 2 -extfile "$WORK/leaf.cnf" -out "$WORK/cert.pem"
} 2> "$WORK/openssl.log"
bun scripts/fake-oauth.ts "$FAKE_PORT" "$WORK/cert.pem" "$WORK/key.pem" > "$WORK/fake.log" 2>&1 & FAKE_PID=$!
NODE_EXTRA_CA_CERTS="$WORK/ca.pem" node_modules/.bin/vite --port "$VITE_PORT" --strictPort > "$WORK/vite.log" 2>&1 & VITE_PID=$!
for i in $(seq 300); do api GET status 2>/dev/null | jq -e .phase >/dev/null 2>&1 && break; kill -0 "$VITE_PID" 2>/dev/null || { tail -20 "$WORK/vite.log" >&2; exit 2; }; sleep 2; done
fake | jq -e .clients >/dev/null
# 途中で止まった前の回の登録が残っていると、いまの偽物が知らないクライアントでつなぎ直そうとする
forget; before="$(api GET mcp | jq -c '.servers|length')"

echo "## 画面の「つなぐ」から、サービスで許可して戻る"
ab set viewport 900 1000 >/dev/null
ab open "$URL/yonabe" >/dev/null; until_js 'document.querySelector("#mcp-presets button")'
check "Notion のボタンがある" "$(js 'document.querySelector("#mcp-presets button").dataset.preset')" notion
js 'document.getElementById("mcp-section").scrollIntoView(); "ok"' >/dev/null; shot 1-before
js "document.getElementById('mcp-name').value='oauth-check'; document.getElementById('mcp-url').value='$FAKE/mcp'; 'ok'" >/dev/null
press '#mcp-add'; until_js 'document.getElementById("allow")'; shot 2-consent
check "サービスの画面に移り、道具を足していない" "$(ab get url | cut -d'?' -f1) $(api GET mcp | jq -c '.servers|length')" "$FAKE/authorize $before"
press '#allow'; until_js 'document.querySelector("#mcp-list li[data-server=oauth-check]")'; sleep 1; shot 3-connected
check "戻った画面に、ログインしたサーバが出る" "$(js '(({dataset:d})=>[d.auth,d.signIn,d.allowed,d.total,d.runs].join(" "))(document.querySelector("#mcp-list li[data-server=oauth-check]"))')" "oauth ok 2 3 false"
check "code と state は、URL に残らない" "$(ab get url)" "$URL/yonabe"

echo "## 断ったとき"
js "document.getElementById('mcp-name').value='oauth-denied'; document.getElementById('mcp-url').value='$FAKE/mcp'; 'ok'" >/dev/null
press '#mcp-add'; until_js 'document.getElementById("deny")'; press '#deny'
until_js 'document.querySelector("main[data-code]")'; shot 4-denied
check "理由が出て、足されない" "$(js 'document.querySelector("main").dataset.code') $(server oauth-denied)" "mcp_oauth_denied "

echo "## コンテナの中から道具を呼ぶ"
STARTED=1; api POST start | jq -c .
for _ in $(seq 150); do phase="$(api GET status | jq -r .phase)"; [ "$phase" = running ] && break; sleep 2; done
[ "$phase" = running ] || { echo "起動しない: $(api GET status | jq -c '{phase,lastError}')" >&2; exit 2; }
C="$(docker ps --format '{{.Names}}' | grep -E "^workerd-[0-9a-f]+-${NAME}-[A-Za-z]+Sandbox-[0-9a-f]+$" | head -1)"
[ -n "$C" ] || { echo "コンテナが見つからない（名前に ${NAME} を含むもの）" >&2; exit 2; }
check "コンテナの設定は、架空のホストの URL だけ" "$(docker exec "$C" cat /etc/claude-code/managed-settings.d/50-yonabe-mcp.json | jq -c '.managedMcpServers["oauth-check"]')" "{\"type\":\"http\",\"url\":\"$GW\"}"
rpc() { docker exec -i -u node "$C" curl -sS -m 60 -X POST "$GW" -H 'content-type: application/json' --data-binary @- <<<"$1"; }
tool() { rpc "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":{}}}" | jq -r '.result.content[0].text // .error.message'; }
check "tools/list は許した道具だけ" "$(rpc '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq -c '[.result.tools[].name]')" '["fake-search","fake-fetch"]'
check "読むだけの道具を呼べる" "$(tool fake-search)" "found by fake-search"
check "許していない道具は断る" "$(tool fake-create-page | grep -c 'is not allowed')" 1

echo "## トークンが切れたとき"
fake '{"expireAccess":true}' >/dev/null
for i in 1 2 3 4 5 6; do tool fake-search > "$WORK/call-$i" & pids[i]=$!; done; wait "${pids[@]}"
check "同時に6回呼んでも、全部に答えが返る" "$(cat "$WORK"/call-* | sort | uniq -c | tr -s ' ')" " 6 found by fake-search"
check "更新は1回で、ログインは生きている" "$(fake | jq -c '[.refreshes,.grants[0]]')" '[1,{"dead":false,"renewed":1}]'

echo "## トークンがコンテナに無い"
values="$(curl -sS --cacert "$WORK/ca.pem" "$FAKE/control?values=1" | jq -r '.values[]')"
check "探す値がある（access、refresh、使い終わった refresh）" "$(( $(wc -l <<<"$values") >= 3 ))" 1
hits=""; while read -r v; do hits+="$(printf '%s\n' "$v" | scripts/container-scan.sh "$C")"; done <<<"$values"
check "コンテナのファイルにもプロセスにも無い" "$hits" ""
MARK="yonabe-scan-control-$RANDOM$RANDOM"; docker exec -u node "$C" sh -c "echo $MARK > /tmp/i7-control"
check "同じ探し方で、置いた目印は見つかる（対照）" "$(printf '%s\n' "$MARK" | scripts/container-scan.sh "$C")" /tmp/i7-control
check "API の応答とページにも無い" "$(grep -cF -f <(printf '%s\n' "$values") <<<"$(api GET mcp)$(api GET status)$(curl -sS "$URL/yonabe")" || true)" 0

echo "## ログインが切れたとき"
fake '{"endGrants":true}' >/dev/null
check "更新したばかりのトークンが断られても、1分は更新しない" "$(tool fake-search | grep -c 'even after it was renewed') $(fake | jq .refreshes)" "1 1"
sleep 61
check "1分たつと更新を試し、ログインが切れたと伝える" "$(tool fake-search | grep -c 'has ended') $(fake | jq .refreshes)" "1 2"
check "それからは、認可サーバへ送らない" "$(tool fake-search | grep -c 'has ended') $(fake | jq .refreshes)" "1 2"
ab open "$URL/yonabe" >/dev/null; until_js 'document.querySelector("#mcp-list li[data-sign-in=reconnect]")'
js 'document.getElementById("mcp-section").scrollIntoView(); "ok"' >/dev/null; shot 5-reconnect
press '#mcp-list li[data-server=oauth-check] button[data-action=reconnect]'; until_js 'document.getElementById("allow")'; press '#allow'
until_js 'document.querySelector("#mcp-list li[data-server=oauth-check][data-sign-in=ok]")'
check "つなぎ直すと、動いているコンテナからまた呼べる" "$(tool fake-search)" "found by fake-search"
check "つなぎ直しでは、登録を増やさない（2は、断った分を含む）" "$(fake | jq .clients)" 2

echo "## 消す"
press '#mcp-list li[data-server=oauth-check] button[data-action=delete]'; until_js '!document.querySelector("#mcp-list li[data-server=oauth-check]")'; shot 6-deleted
check "サービスの側のログインも取り消す" "$(fake | jq -c '[.revoked,.grants[-1].dead]')" '[1,true]'
check "消すと、すぐ断る" "$(tool fake-search | grep -c 'no such MCP server')" 1
in_settings() { docker exec "$C" sh -c 'cat /etc/claude-code/managed-settings.d/50-yonabe-mcp.json 2>/dev/null || echo {}' | jq '.managedMcpServers // {} | has("oauth-check")'; }
for _ in $(seq 10); do [ "$(in_settings)" = false ] && break; sleep 1; done
check "コンテナの設定からも消える" "$(in_settings)" false
check "Worker が vite に出したログに、トークンが無い" "$(grep -cF -f <(printf '%s\n' "$values") "$WORK/vite.log" || true)" 0
check "Worker が vite に出したログに、code の付いた URL が無い" "$(grep -cE '[?&]code=' "$WORK/vite.log" || true)" 0
[ -z "$OUT" ] || fake > "$OUT/fake-service.json"
if [ "$bad" = 0 ]; then echo PASS; else echo FAIL; exit 1; fi
