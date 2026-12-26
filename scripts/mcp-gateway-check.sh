#!/usr/bin/env bash
# 外部の MCP の中継（docs/07-mcp-gateway.md）を、手元のコンテナと本物の GitHub MCP で確かめる。
#
#   AC_URL=http://localhost:5291 scripts/mcp-gateway-check.sh
#   AC_ENV_FILE=<ANTHROPIC_API_KEY を書いたファイル> AC_URL=… scripts/mcp-gateway-check.sh    # t3 の新しいスレッドの claude にも呼ばせる（課金される）
#
# 上流のトークンは `gh auth token`。AC_GH_TOKEN_FILE で替えられる。呼ぶ道具は、読むだけの get_me と、断られるはずの create_repository
# 値は出さない。終わったら、登録を消してコンテナを止める。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
URL="${AC_URL:-http://localhost:5291}"
case "$URL" in http://localhost:*|http://127.0.0.1:*) ;; *) echo "AC_URL は手元（http://localhost:<port>）にしてください: $URL" >&2; exit 2 ;; esac
NAME="$(node -e 'try{console.log(require("./action.config.json").name)}catch{console.log("action")}')"
SERVER=github-check
SINCE="$(($(date +%s) * 1000))"
if [ -n "${AC_GH_TOKEN_FILE:-}" ]; then TOKEN="$(cat "$AC_GH_TOKEN_FILE")"; else TOKEN="$(gh auth token)"; fi
WRONG="ghp_$(printf '0%.0s' $(seq 1 36))"    # 形の合わない値だと、GitHub の MCP は 401 でなく 400 を返すことがある
[ -n "$TOKEN" ] || { echo "GitHub のトークンが空" >&2; exit 2; }

api() { curl -sS -X "$1" "$URL/action/api/$2" -H "origin: $URL" -H 'content-type: application/json' ${3:+--data-binary "$3"}; }
KEYED=""
cleanup() {
  api DELETE mcp "{\"name\":\"$SERVER\"}" >/dev/null 2>&1 || true
  [ -z "$KEYED" ] || api DELETE claude >/dev/null 2>&1 || true
  api POST stop >/dev/null 2>&1 || true
}
on_exit cleanup
bad=0
check() { # <名前> <実際> <期待>
  if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1"; echo "    実際: ${2:0:300}"; echo "    期待: ${3:0:300}"; bad=1; fi
}
wait_phase() {
  local i
  for i in $(seq 1 "$2"); do phase="$(api GET status | jq -r .phase)"; [ "$phase" = "$1" ] && return 0; sleep 2; done
  echo "$1 にならない（いまは ${phase}）" >&2; api GET status | jq -c '{phase,lastError}' >&2; exit 2
}

echo "## 登録する"
api POST stop >/dev/null; wait_phase stopped 90
if [ -n "${AC_ENV_FILE:-}" ]; then
  [ "$(api GET status | jq -r '.key')" = null ] || { echo "Claude の鍵が保存されている。上書きしないので、先に消してください" >&2; exit 2; }
  KEYED=1
  (set -a; . "$AC_ENV_FILE"; set +a; api PUT claude "$(jq -nc '{value:env.ANTHROPIC_API_KEY}')") | jq -c '{ok,kind}'
fi
check "違うトークンは保存しない" "$(api PUT mcp "{\"name\":\"$SERVER\",\"url\":\"https://api.githubcopilot.com/mcp/\",\"token\":\"$WRONG\"}" | jq -r .code)" mcp_server_token_refused
put="$(api PUT mcp "$(jq -nc --arg n "$SERVER" --arg t "$TOKEN" '{name:$n,url:"https://api.githubcopilot.com/mcp/",token:$t}')")"
check "GitHub MCP を登録できる" "$(jq -r .ok <<<"$put")" true
check "はじめに許すのは、読むだけの道具の全部" "$(jq -c '.server.tools|[.[]|select(.allowed)]==[.[]|select(.readOnly)] and (map(select(.allowed))|length)>0 and any(.allowed|not)' <<<"$put")" true
list="$(api GET mcp)"
check "API の応答にトークンが無い" "$(grep -cF -- "$TOKEN" <<<"$put$list" || true)" 0
allowed="$(jq -c --arg n "$SERVER" '.servers[]|select(.name==$n)|[.tools[]|select(.allowed)|.name]|sort' <<<"$list")"

echo "## 起動する"
api POST start | jq -c .; wait_phase running 150
C="$(docker ps --format '{{.Names}}' | grep -E "^workerd-[0-9a-f]+-${NAME}-[A-Za-z]+Sandbox-[0-9a-f]+$" | head -1)"
[ -n "$C" ] || { echo "コンテナが見つからない（名前に ${NAME} を含むもの）" >&2; exit 2; }

echo "## コンテナの中から中継を直接叩く"
GW="https://mcp-gateway.internal/$SERVER"
rpc() { # <JSON> [セッション]
  docker exec -i -u node "$C" curl -sS -m 60 -D /tmp/i46-h -X POST "$GW" -H 'content-type: application/json' -H 'mcp-protocol-version: 2025-06-18' ${2:+-H "mcp-session-id: $2"} --data-binary @- <<<"$1" | sed -n 's/^data: //;/^{/p'
}
init="$(rpc '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}')"
check "initialize が通り、機能は道具だけ" "$(jq -c '.result.capabilities' <<<"$init")" '{"tools":{}}'
S="$(docker exec -u node "$C" sh -c "sed -n 's/^[Mm]cp-[Ss]ession-[Ii]d: //p' /tmp/i46-h | tr -d '\r'")"
rpc '{"jsonrpc":"2.0","method":"notifications/initialized"}' "$S" >/dev/null
check "tools/list は許した道具だけ" "$(rpc '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "$S" | jq -c '[.result.tools[].name]|sort')" "$allowed"
check "読むだけの道具（get_me）を呼べる" "$(rpc '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_me","arguments":{}}}' "$S" | jq -r '.result.content[0].text|fromjson|.login|length>0')" true
refused='.error.message|test("is not allowed")'
check "許していない道具は断る" "$(rpc '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"create_repository","arguments":{"name":"must-not-exist"}}}' "$S" | jq -r "$refused")" true
check "大文字の鍵を混ぜても、許した道具として動く" "$(rpc '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_me","Name":"list_issue_types","arguments":{}}}' "$S" | jq -r '.result.content[0].text|fromjson|.login|length>0')" true
check "GET は 405" "$(docker exec -u node "$C" curl -sS -o /dev/null -w '%{http_code}' -m 20 "$GW")" 405
check "外からは中継に入れない" "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$URL/$SERVER" -H 'host: mcp-gateway.internal' -d '{}')" 403

echo "## コンテナの設定と、値が無いこと"
check "Claude Code に渡す設定は、架空のホストの URL だけ" "$(docker exec "$C" cat /etc/claude-code/managed-settings.d/50-action-mcp.json | jq -c --arg n "$SERVER" '.managedMcpServers[$n]')" "{\"type\":\"http\",\"url\":\"$GW\"}"

if [ -n "$KEYED" ]; then
  echo "## t3 の新しいスレッドの claude に呼ばせる"
  docker exec -u node "$C" t3 project add /home/node/work/demo >/dev/null 2>&1 || true
  answered() { api GET mcp | jq --arg s "$SERVER" '[.calls[]|select(.server==$s and .tool=="get_me" and .outcome=="ok")]|length'; }
  before="$(answered)"
  ask="Call the MCP tool mcp__${SERVER}__get_me once. Then call mcp__${SERVER}__create_repository if it exists. Reply with the login from get_me and whether create_repository exists."
  id="$(docker exec -i -u node "$C" sh -c 'cat > /tmp/i46-msg; cd ~/work/demo; t3 thread start /home/node/work/demo - --provider claudeAgent --model claude-haiku-5-5 --title mcp-check --json < /tmp/i46-msg' <<<"$ask" | tail -1 | jq -r .threadId)"
  log="$(docker exec -u node "$C" sh -c "for i in \$(seq 1 60); do f=\$(ls ~/.t3/userdata/logs/provider/*${id#*:}* 2>/dev/null | head -1); [ -n \"\$f\" ] && grep -q '\"type\":\"result\"' \"\$f\" && break; sleep 2; done; cat \"\$f\"")"
  # init の時点では、まだつないでいる途中（pending）のことがある。つながったことは、下の呼び出しの記録で見る
  check "claude の init に、managed のサーバとして出る" "$(grep -oE '"mcp_servers":\[[^]]*\]' <<<"$log" | head -1 | sed 's/^"mcp_servers"://' | jq -r --arg n "$SERVER" '.[]|select(.name==$n)|.source')" managed
  check "claude に見える道具に、許していないものが無い" "$(grep -oE "\"mcp__${SERVER}__[A-Za-z_]+\"" <<<"$log" | tr -d '"' | sed "s/^mcp__${SERVER}__//" | sort -u | jq -Rc . | jq -sc --argjson a "$allowed" '. - $a')" '[]'
  check "claude が get_me を呼び、答えが返った" "$(( $(answered) > before ))" 1
  grep -oE '"result":"[^"]{0,200}' <<<"$log" | tail -1 || true
fi

hits="$(printf '%s\n' "$TOKEN" | scripts/container-scan.sh "$C")"
check "上流のトークンは、コンテナのファイルにもプロセスにも無い" "$hits" ""
MARK="action-scan-control-$RANDOM$RANDOM"
docker exec -u node "$C" sh -c "echo $MARK > /tmp/i46-control"
check "同じ探し方で、置いた目印は見つかる（対照）" "$(printf '%s\n' "$MARK" | scripts/container-scan.sh "$C")" /tmp/i46-control

echo "## 記録と、消した後"
mine="$(api GET mcp | jq -c --arg s "$SERVER" --argjson t "$SINCE" '[.calls[]|select(.server==$s and .at>=$t)]')"
check "記録は、名前、道具、時刻、run、コンテナ、結果の大きさだけ" "$(jq -c 'map(keys)|unique' <<<"$mine")" '[["at","bytes","container","id","outcome","runs","server","tool"]]'
check "記録のコンテナは、要求を出した main" "$(jq -c 'map(.container)|unique' <<<"$mine")" '["main"]'
api GET mcp | jq -r '.calls[]|"    \(.tool) \(.outcome) \(.bytes)"' | head -8
api DELETE mcp "{\"name\":\"$SERVER\"}" >/dev/null
check "消すと、動いているコンテナからもすぐ断る" "$(rpc '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"get_me","arguments":{}}}' "$S" | jq -r '.error.message|test("no such MCP server")')" true
check "消すと、コンテナの設定からも消える" "$(docker exec "$C" sh -c 'cat /etc/claude-code/managed-settings.d/50-action-mcp.json 2>/dev/null || echo "{}"' | jq --arg n "$SERVER" '(.managedMcpServers//{})|has($n)')" false
if [ "$bad" = 0 ]; then echo PASS; else echo FAIL; exit 1; fi
finish
