#!/usr/bin/env bash
# 設定のチャット（docs/11-settings-chat.md）を、手元のコンテナで最初から最後まで確かめる。
# 設定の台を起こし、その台の中からは設定を読めること、main の中と外からは読めないことを見る。
# 設定を変える案は、設定の台からだけ作れ、承認の画面のフォームを押すまで何も変わらないことを見る。
# 本物の Claude Code も設定の台と main で1回ずつ動かす。モデルは偽の Messages API（scripts/transcript-model.ts）なので、鍵は要らず、課金もされない。
#
#   AC_URL=http://localhost:5291 scripts/settings-chat-check.sh [記録の置き場]
#
# 始める前に全部のコンテナを止め、終わったら、変えた設定を戻してコンテナを止める。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
URL="${AC_URL:-http://localhost:5291}"
case "$URL" in http://localhost:*|http://127.0.0.1:*) ;; *) echo "AC_URL は手元（http://localhost:<port>）にしてください: $URL" >&2; exit 2 ;; esac
OUT="${1:-}"
NAME="$(node -e 'try{console.log(require("./action.config.json").name)}catch{console.log("action")}')"
W=$(mktemp -d); MODEL_PID=""; SAVED=""
GW="https://mcp-gateway.internal/_action/settings"
REFUSED="these tools only answer the settings chat"

api() { curl -sS -X "$1" "$URL/action/api/$2" -H "origin: $URL" -H 'content-type: application/json' ${3:+--data-binary "$3"}; }
cleanup() {
  [ -z "$MODEL_PID" ] || kill "$MODEL_PID" 2>/dev/null || true
  [ -z "$SAVED" ] || api PUT settings "$SAVED" >/dev/null 2>&1 || true
  api POST stop >/dev/null 2>&1 || true
  if [ -n "$OUT" ]; then mkdir -p "$OUT" && cp "$W"/*.json "$W"/*.jsonl "$W"/*.txt "$OUT"/ 2>/dev/null || true; fi
  rm -rf "$W"
}
on_exit cleanup
bad=0
check() { # <名前> <実際> <期待>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "NG   $1"; echo "       実際: ${2:0:300}"; echo "       期待: ${3:0:300}"; bad=1; fi
}
containers() { docker ps --format '{{.Names}}' | grep -E "^workerd-[0-9a-f]+-${NAME}-[A-Za-z]+Sandbox-[0-9a-f]+$" || true; }
is_settings() { docker exec "$1" sh -c 'grep -q "\"action-settings\"" /etc/claude-code/managed-settings.d/50-action-mcp.json 2>/dev/null'; }
wait_for() { # <名前> <秒> <条件の命令...>
  local i what=$1 sec=$2; shift 2
  for ((i = 0; i < sec; i += 2)); do "$@" && return 0; sleep 2; done
  echo "待っても来ない: $what" >&2; api GET status | jq -c '{phase,lastError}' >&2; api GET settings-chat >&2; exit 2
}
main_is() { [ "$(api GET status | jq -r .phase)" = "$1" ]; }
chat_is() { [ "$(api GET settings-chat | jq -r .phase)" = "$1" ]; }
chat_open() { api GET settings-chat | jq -e '.phase == "running" and .environment != null' >/dev/null; }
rpc() { # <コンテナ> <JSON>。応答の本文の後ろに、HTTP の状態を1行で足す
  docker exec -i -u node "$1" curl -sS -m 60 -w '\nhttp=%{http_code}\n' -X POST "$GW" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-06-18' --data-binary @- <<<"$2" | sed 's/^data: //' | grep -E '^(\{|http=)'
}
body() { grep -v '^http=' <<<"$1" | head -1; }
INIT='{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}'
LIST='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
call() { local a="${2-}"; [ -n "$a" ] || a='{}'; jq -cn --arg n "$1" --argjson a "$a" '{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:$n,arguments:$a}}'; }
value() { body "$1" | jq -c '.result.structuredContent'; }
limit_now() { api GET settings | jq -r ".values.$1"; }
page_of() { curl -sS -w '\nhttp=%{http_code}\n' "$URL/action/changes/$1" -H 'accept-language: en'; }
nonce_of() { page_of "$1" | grep -o 'name="nonce" value="[0-9a-f]*"' | cut -d'"' -f4; }
decide() { # <案の id> <approve|reject> [フォームの値]。値を省くと、承認の画面から読む
  local n="${3-$(nonce_of "$1")}"
  curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -X POST "$URL/action/changes/$1" -H "origin: $URL" --data-urlencode "decision=$2" --data-urlencode "nonce=$n"
}
state_of() { value "$(rpc "$S" "$(call get_change "{\"id\":\"$1\"}")")" | jq -r .state; }

echo "## 止めてから始める"
api POST stop >/dev/null; wait_for "main が止まる" 120 main_is stopped; wait_for "設定の台が止まる" 120 chat_is stopped
check "止まっている" "$(api GET settings-chat | jq -r .phase)" stopped

echo "## 「設定のチャットを開く」"
check "押すと受け付ける" "$(api POST settings-chat | jq -c .)" '{"ok":true}'
wait_for "設定の台が起きる" 240 chat_open
check "起きるのは設定の台だけ。main は起こさない" "$(api GET status | jq -c '{phase,runContainers}')" '{"phase":"stopped","runContainers":1}'
S="$(containers | head -1)"
check "コンテナは1台" "$(containers | wc -l | tr -d ' ')" 1
check "画面の行き先は、その台の t3 の environmentId" "$(docker exec -u node "$S" curl -sS -m 10 http://localhost:3780/.well-known/t3/environment | jq -r .environmentId)" "$(api GET settings-chat | jq -r .environment)"
check "設定の台の Claude Code に渡す MCP は、設定の MCP だけ" "$(docker exec "$S" cat /etc/claude-code/managed-settings.d/50-action-mcp.json | jq -c .)" "{\"managedMcpServers\":{\"action-settings\":{\"type\":\"http\",\"url\":\"$GW\"}}}"

echo "## main も起こす（別の会話のコンテナ）"
api POST start >/dev/null; wait_for "main が起きる" 240 main_is running
M=""
for c in $(containers); do [ "$c" = "$S" ] || M=$c; done
[ -n "$M" ] || { echo "main のコンテナが見つからない" >&2; exit 2; }
check "コンテナは2台" "$(containers | wc -l | tr -d ' ')" 2
check "main の Claude Code には、設定の MCP を渡さない" "$(is_settings "$M" && echo given || echo none)" none

echo "## 設定の台の中から読む"
r="$(rpc "$S" "$INIT")"
check "initialize が通る" "$(body "$r" | jq -c '.result.serverInfo.name')" '"action-settings"'
r="$(rpc "$S" "$LIST")"; body "$r" >"$W/tools.json"
check "読む道具は5つ" "$(body "$r" | jq -c '[.result.tools[]|select(.annotations.readOnlyHint)|.name]|sort')" '["get_change","get_credentials","get_settings","get_status","list_mcp_servers"]'
check "読むだけでない道具は、案を作る3つだけ" "$(body "$r" | jq -c '[.result.tools[]|select(.annotations.readOnlyHint|not)|.name]|sort')" '["propose_default_model","propose_limits","propose_mcp_tools"]'
page="$(api GET settings)"
SAVED="$(jq -c '{limits: (.values|with_entries(select(.key as $k|$ARGS.named.saved|index($k))))}' --argjson saved "$(jq -c .saved <<<"$page")" <<<"$page")"
idle="$(jq -r .values.idleMinutes <<<"$page")"
r="$(rpc "$S" "$(call get_settings)")"; body "$r" >"$W/get_settings.json"
check "get_settings は、画面と同じ値を返す" "$(body "$r" | jq -c '.result.structuredContent.limits|map_values(.value)')" "$(jq -c .values <<<"$page")"
next=$((idle == 240 ? 239 : idle + 1))
check "画面で値を変える" "$(api PUT settings "$(jq -c --argjson n "$next" '.limits.idleMinutes=$n' <<<"$SAVED")" | jq -r .ok)" true
r="$(rpc "$S" "$(call get_settings)")"
check "変えた値は、次の呼び出しで読める" "$(body "$r" | jq -c '.result.structuredContent.limits.idleMinutes|{value,setOnPage}')" "{\"value\":$next,\"setOnPage\":true}"
all="$(for t in get_settings list_mcp_servers get_credentials get_status; do rpc "$S" "$(call "$t")"; done)"
echo "$all" >"$W/read-tools.txt"
check "4つの道具がどれも答える" "$(grep -c '"structuredContent"' <<<"$all")" 4
check "道具の答えに、鍵とトークンの形の文字列が無い" "$(grep -cE 'ghp_|gho_|github_pat_|sk-ant-|Bearer ' <<<"$all" || true)" 0
check "get_credentials は値を返さないと書く" "$(grep -c '"values":"never returned"' <<<"$all" | awk '{print ($1 > 0)}')" 1

echo "## main の中からは読めない（別の会話から届かない）"
for m in "$INIT" "$LIST" "$(call get_settings)" "$(call get_credentials)"; do
  r="$(rpc "$M" "$m")"; echo "$r" >>"$W/refused.txt"
  what="$(jq -r '.method + " " + (.params.name // "")' <<<"$m")"
  check "main からの ${what}は断る。HTTP は 200" "$(body "$r" | jq -r --arg t "$REFUSED" '(has("result")|not) and (.error.message|contains($t))') $(grep '^http=' <<<"$r")" "true http=200"
done
ext() { docker exec -i -u node "$1" curl -sS -m 30 -X POST https://mcp-gateway.internal/no-such-server -H 'content-type: application/json' --data-binary "$LIST" | jq -r .error.message; }
check "設定の台からは、外部の MCP の中継も使えない" "$(ext "$S")" "action app: external MCP servers are closed in the settings chat. Use them from another conversation."
check "main からの外部の MCP の中継は、今までどおり登録を見て答える" "$(ext "$M")" "action app: no such MCP server. It may have been removed on the action page."
check "外から、架空のホストを名乗っても入れない" "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$URL/_action/settings" -H 'host: mcp-gateway.internal' -H 'content-type: application/json' -d "$LIST")" 403
outside="$(curl -sS -w '\nhttp=%{http_code}\n' -X POST "$URL/_action/settings" -H "origin: $URL" -H 'content-type: application/json' -d "$LIST")"
check "外から、画面の origin で叩いても、道具の一覧は返らない" "$(grep -c get_settings <<<"$outside" || true) $(grep '^http=' <<<"$outside")" "0 http=404"

echo "## 変更の案と承認"
want=$((next - 1))
r="$(rpc "$S" "$(call propose_limits "{\"idleMinutes\":$want}")")"; body "$r" >"$W/propose.json"
id="$(value "$r" | jq -r .id)"
check "設定の台から案を作れる。答えは、承認の画面の道と、今と後の値" "$(value "$r" | jq -c '{state,approveAt,changes}')" "{\"state\":\"pending\",\"approveAt\":\"/action/changes/$id\",\"changes\":[{\"item\":\"limit\",\"key\":\"idleMinutes\",\"before\":$next,\"after\":$want}]}"
check "案を作っただけでは、設定は変わらない" "$(limit_now idleMinutes)" "$next"
check "承認を待つ変更の一覧に出る" "$(api GET changes | jq -c '[.changes[]|{id,kind,state}]')" "[{\"id\":\"$id\",\"kind\":\"limits\",\"state\":\"pending\"}]"
p="$(page_of "$id")"; echo "$p" >"$W/change-pending.txt"
check "承認の画面は、今と後の値とフォームを出し、script を持たない" "$(grep -c 'data-state="pending"' <<<"$p") $(grep -c "<td data-before>$next</td><td data-after>$want</td>" <<<"$p") $(grep -c '<form method="post">' <<<"$p") $(grep -ci '<script' <<<"$p" || true) $(grep '^http=' <<<"$p")" "1 1 1 0 http=200"
check "画面を開いただけでは、設定は変わらない" "$(limit_now idleMinutes) $(state_of "$id")" "$next pending"
n1="$(nonce_of "$id")"
seen="$(cat "$W/propose.json")$(api GET changes)$(rpc "$S" "$(call get_change "{\"id\":\"$id\"}")")"
check "フォームには、承認の画面にしか出ない値がある。道具の答えと一覧には無い" "${#n1} $(grep -c "$n1" <<<"$seen" || true)" "32 0"
check "id と決め方だけの POST では、承認できない" "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$URL/action/changes/$id" -H "origin: $URL" --data-urlencode decision=approve) $(limit_now idleMinutes) $(state_of "$id")" "403 $next pending"
check "値の違う POST でも、承認できない" "$(decide "$id" approve "$(printf '%032d' 0)" | cut -d' ' -f1) $(limit_now idleMinutes) $(state_of "$id")" "403 $next pending"
check "別のサイトからの POST は断る" "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$URL/action/changes/$id" -H 'origin: https://other.example.com' --data-urlencode decision=approve)" 403
check "Origin の無い POST も断る" "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$URL/action/changes/$id" --data-urlencode decision=approve)" 403
check "決め方の無い POST は断る" "$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$URL/action/changes/$id" -H "origin: $URL" --data-urlencode decision=yes)" 400
r="$(rpc "$M" "$(call propose_limits "{\"idleMinutes\":$want}")")"; echo "$r" >>"$W/refused.txt"
check "main の中からは、案を作れない" "$(body "$r" | jq -r --arg t "$REFUSED" '(has("result")|not) and (.error.message|contains($t))') $(grep '^http=' <<<"$r")" "true http=200"
r="$(rpc "$M" "$(call get_change "{\"id\":\"$id\"}")")"
check "main の中からは、案を読めない" "$(body "$r" | jq -r --arg t "$REFUSED" '(has("result")|not) and (.error.message|contains($t))')" true
check "ここまで、設定は変わらず、待っている案は1件のまま" "$(limit_now idleMinutes) $(api GET changes | jq -r '.changes|length')" "$next 1"
check "「やめる」を押すと、同じ画面へ戻る" "$(decide "$id" reject)" "303 $URL/action/changes/$id"
check "やめた案では、設定は変わらない" "$(limit_now idleMinutes) $(state_of "$id")" "$next rejected"
check "やめた案を、前に開いた画面の値で承認しても、変わらない" "$(decide "$id" approve "$n1" | cut -d' ' -f1) $(limit_now idleMinutes) $(state_of "$id")" "303 $next rejected"
closed="$(page_of "$id")"
check "やめた案の画面には、もうフォームの値が無い" "$(grep -c 'name="nonce"' <<<"$closed" || true) $(grep -c 'data-state="rejected"' <<<"$closed" || true)" "0 1"
r="$(rpc "$S" "$(call propose_limits "{\"idleMinutes\":$want}")")"; id2="$(value "$r" | jq -r .id)"
check "「承認して変える」を押すと、設定が変わる" "$(decide "$id2" approve | cut -d' ' -f1) $(limit_now idleMinutes) $(state_of "$id2")" "303 $want applied"
p="$(page_of "$id2")"; echo "$p" >"$W/change-applied.txt"
check "決めた後の画面は、結果を出し、フォームを出さない" "$(grep -c 'data-state="applied"' <<<"$p") $(grep -c '<form' <<<"$p" || true) $(grep '^http=' <<<"$p")" "1 0 http=200"
r="$(rpc "$S" "$(call get_settings)")"
check "get_settings も、変えた値と、上げられる限度を返す" "$(value "$r" | jq -c '.limits.idleMinutes|{value,ok:(.chatCanRaiseTo == ([.configFile * 2, .max]|min))}')" "{\"value\":$want,\"ok\":true}"
cap="$(value "$r" | jq -r .limits.monthlyHours.chatCanRaiseTo)"; top="$(value "$r" | jq -r .limits.monthlyHours.max)"; month="$(limit_now monthlyHours)"
if [ "$(jq -n --argjson c "$cap" --argjson t "$top" --argjson m "$month" '$c < $t and $m <= $c')" = true ]; then
  r="$(rpc "$S" "$(call propose_limits "{\"monthlyHours\":$(jq -n --argjson c "$cap" '$c + 1')}")")"; body "$r" >"$W/propose-too-high.json"
  check "設定ファイルの値の2倍より上は、案にもできない" "$(body "$r" | jq -r '.result.isError') $(body "$r" | jq -r --arg c "$cap" '.result.content[0].text|fromjson|.error|contains("can raise monthlyHours to \($c) at most")')" "true true"
  check "断った後も、月の上限は変わらず、待っている案は無い" "$(limit_now monthlyHours) $(api GET changes | jq -r '.changes|length')" "$month 0"
else
  echo "skip 2倍より上の案（この導入の monthlyHours は、もう上げられる限度の上にある）"
fi
r="$(rpc "$S" "$(call propose_limits '{"idleMinutes":5,"token":"not-a-real-token"}')")"; body "$r" >"$W/propose-extra.json"
check "決めていない引数を付けた案は断る。待っている案は増えない" "$(body "$r" | jq -r '(.result.isError == true) or has("error")') $(api GET changes | jq -r '.changes|length')" "true 0"

echo "## hook の文"
hook() { docker exec -u node "$1" sh -c 'mkdir -p ~/.t3/scratch/settings-check && cd ~/.t3/scratch/settings-check && /opt/agent-cloud/project-hook.sh'; }
in_settings="$(hook "$S")"; in_main="$(hook "$M")"
check "設定の台の No project の会話には、設定のチャットの文を入れる" "$(grep -c 'this is the settings chat' <<<"$in_settings")" 1
check "設定の台では、決めるのは本人だけだと伝える" "$(grep -c 'Only the user can approve' <<<"$in_settings")" 1
check "設定の台では、repo の選び方を伝えない" "$(grep -c 'action-project' <<<"$in_settings" || true)" 0
check "main の No project の会話には、今までどおり repo の選び方を入れる" "$(grep -c 'no project is chosen' <<<"$in_main")" 1
check "main の会話には、設定のチャットの文を入れない" "$(grep -c 'settings chat' <<<"$in_main" || true)" 0

echo "## 本物の Claude Code に呼ばせる（偽のモデル）"
PORT=$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)')
bun scripts/transcript-model.ts "$PORT" "$W/model.jsonl" >"$W/model.log" 2>&1 &
MODEL_PID=$!; disown
for _ in $(seq 40); do grep -qs ready "$W/model.log" && break; sleep 0.25; done
grep -qs ready "$W/model.log" || { echo "偽のモデルが起きない" >&2; exit 2; }
claude_in() { # <コンテナ> <記録の名前> [筋書き]
  : >"$W/model.jsonl"
  docker exec -u node -w /home/node/.t3/scratch/settings-check -e ANTHROPIC_BASE_URL="http://host.docker.internal:$PORT" -e ANTHROPIC_API_KEY=fake -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    -e NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt "$1" timeout 150 claude -p --output-format stream-json --verbose --model claude-haiku-5-5 \
    --allowedTools mcp__action-settings 'Bash(sleep 2)' -- "SCN:${3:-settings} what are the limits?" >"$W/claude-$2.jsonl" 2>"$W/claude-$2.err.txt" || true
  cp "$W/model.jsonl" "$W/model-$2.jsonl"
}
servers() { grep '"subtype":"init"' "$W/claude-$1.jsonl" | head -1 | jq -c '[.mcp_servers[]|select(.name=="action-settings")|{status,source}]'; }
results() { jq -c '[.messages[].content|arrays|.[]|select(.type=="tool_result")|{error:(.is_error==true),text:(.content|if type=="string" then . else map(.text//"")|join("") end)}]|map(select(.text|startswith("(Bash completed")|not))' "$W/model-$1.jsonl" | tail -1; }
claude_in "$S" settings
check "設定の台の claude には、managed のサーバとしてつながる" "$(servers settings)" '[{"status":"connected","source":"managed"}]'
check "claude が get_settings を呼び、承認で変えた後の値が返る" "$(results settings | jq -c --argjson n "$want" 'length == 1 and (.[0].error|not) and (.[0].text|fromjson|.limits.idleMinutes.value == $n)')" true
check "claude に渡る文脈に、設定のチャットの文が入る" "$(head -1 "$W/model-settings.jsonl" | grep -c 'this is the settings chat')" 1
claude_in "$M" main
check "main の claude には、設定の MCP が無い" "$(servers main)" '[]'
check "main の claude が同じ道具を呼んでも、設定は返らない" "$(results main | jq -c 'length == 1 and .[0].error and (.[0].text|contains("idleMinutes")|not)')" true

echo "## 本物の Claude Code に案を作らせ、画面で承認する"
api_idle="$(limit_now apiIdleMinutes)"
[ "$api_idle" != 2 ] || { echo "apiIdleMinutes が 2 の導入では、この段を流せない。画面で別の値にしてから流す" >&2; exit 2; }
claude_in "$S" propose propose
made="$(results propose | jq -c '.[0].text|fromjson|{state,approveAt,changes}')"
id3="$(jq -r '.approveAt|ltrimstr("/action/changes/")' <<<"$made")"
check "claude が propose_limits を呼ぶと、待っている案が返る" "$(jq -c '{state,changes}' <<<"$made")" "{\"state\":\"pending\",\"changes\":[{\"item\":\"limit\",\"key\":\"apiIdleMinutes\",\"before\":$api_idle,\"after\":2}]}"
check "claude の会話が終わっても、設定は変わっていない" "$(limit_now apiIdleMinutes) $(api GET changes | jq -c '[.changes[].id]')" "$api_idle [\"$id3\"]"
check "画面で承認すると、変わる" "$(decide "$id3" approve | cut -d' ' -f1) $(limit_now apiIdleMinutes) $(state_of "$id3")" "303 2 applied"
claude_in "$M" main-propose propose
check "main の claude が同じ道具を呼んでも、案はできない" "$(results main-propose | jq -c 'length == 1 and .[0].error') $(api GET changes | jq -r '.changes|length')" "true 0"

echo "## 止める"
api POST stop >/dev/null; wait_for "main が止まる" 120 main_is stopped; wait_for "設定の台が止まる" 120 chat_is stopped
check "「保存して止める」で、設定の台も止まる" "$(api GET settings-chat | jq -r .phase)" stopped
left="$(docker ps --format '{{.Names}}')"
check "コンテナが残っていない" "$(grep -cE "^workerd-[0-9a-f]+-${NAME}-[A-Za-z]+Sandbox-[0-9a-f]+$" <<<"$left" || true)" 0
if [ "$bad" = 0 ]; then echo PASS; else echo FAIL; fi
finish "$bad"
