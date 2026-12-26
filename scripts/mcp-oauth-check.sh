#!/usr/bin/env bash
# OAuth でログインする MCP のサーバを、画面の「つなぐ」からコンテナの中の道具の呼び出しまで通す（docs/07-mcp-gateway.md）。
# 認可サーバと MCP のサーバは scripts/fake-oauth.ts の偽物で、外のサービスには何も送らない。Claude の鍵は要らない。
# 偽物は2つ動かす。Yonabe が自分を登録する Notion の形と、ID と secret を貼る Google の形である
#
#   scripts/mcp-oauth-check.sh [画像の置き場]
#
# 偽物は https://mcp.127.0.0.1.nip.io（名前は 127.0.0.1 を指す）で動かし、その場で作った証明書を手元の Worker に信じさせる。
# こうすると、公開された https の URL だけを受ける検査を、手元のために緩めずに済む。
# vite、偽物、コンテナ、ブラウザは、終わると自分が起こした分だけを止める。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
OUT="${1:-}"; [ -z "$OUT" ] || mkdir -p "$OUT"
[ -f .env ] || { echo ".env が無い。AGENT_CLOUD_SECRET と DEV_NO_AUTH=1 を書く（.claude/skills/verify-yonabe/SKILL.md の「手元」）" >&2; exit 2; }
NAME="$(node -e 'try{console.log(require("./yonabe.config.json").name)}catch{console.log("yonabe")}')"
WORK="$(mktemp -d)"
SESSION="mcp-oauth-$$"
free_port() { local p="$1"; while lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; do p=$((p + 1)); done; echo "$p"; }
VITE_PORT="$(free_port 5390)"; FAKE_PORT="$(free_port 5490)"; GFAKE_PORT="$(free_port $((FAKE_PORT + 1)))"
URL="http://localhost:$VITE_PORT"; FAKE="https://mcp.127.0.0.1.nip.io:$FAKE_PORT"; GFAKE="https://mcp.127.0.0.1.nip.io:$GFAKE_PORT"
GW="https://mcp-gateway.internal/oauth-check"
VITE_PID=""; FAKE_PID=""; GFAKE_PID=""; STARTED=""

ab() { AGENT_BROWSER_PROFILE="$WORK/profile" agent-browser --session "$SESSION" --ignore-https-errors --args "--lang=ja-JP,--accept-lang=ja-JP" "$@"; }
js() { printf '%s' "$1" | ab eval --stdin | jq -r .; }
api() { curl -sS -X "$1" "$URL/action/api/$2" -H "origin: $URL" -H 'content-type: application/json' ${3:+--data-binary "$3"}; }
fake() { if [ -n "${1:-}" ]; then curl -sS --cacert "$WORK/ca.pem" -X POST "$FAKE/control" --data-binary "$1"; else curl -sS --cacert "$WORK/ca.pem" "$FAKE/control"; fi; }
gfake() { if [ -n "${1:-}" ]; then curl -sS --cacert "$WORK/ca.pem" -X POST "$GFAKE/control" --data-binary "$1"; else curl -sS --cacert "$WORK/ca.pem" "$GFAKE/control"; fi; }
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
  [ -z "$GFAKE_PID" ] || kill "$GFAKE_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
on_exit cleanup
bad=0
check() { # <名前> <実際> <期待>
  if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1"; echo "    実際: ${2:0:300}"; echo "    期待: ${3:0:300}"; bad=1; fi
}
until_js() { # <式> [秒]
  local i; for ((i = 0; i < ${2:-20}; i++)); do [ "$(js "String(Boolean($1))" 2>/dev/null)" = true ] && return 0; sleep 1; done
  echo "待っても成り立たない: $1（いまの URL: $(ab get url | cut -d'?' -f1)）" >&2; shot failed; exit 2
}
press() { js "document.querySelector('$1').click(); 'ok'" >/dev/null; }
forget() { for n in $(api GET mcp 2>/dev/null | jq -r '.servers[]|select(.url|startswith("https://mcp.127.0.0.1.nip.io:"))|.name' 2>/dev/null); do api DELETE mcp "{\"name\":\"$n\"}" >/dev/null 2>&1 || true; done; }
listed() { api GET mcp | jq -ce '.servers|arrays'; }
server() { jq -c --arg n "$1" '.[]|select(.name==$n)' <<<"$2"; } # <名前> <listed の出力>
# 読めなかった回を「値が無い」と読むと、確かめずに通る（#78）
not_shown() { # <名前> <探す値>
  local mcp status page
  if ! { mcp="$(api GET mcp)" && jq -e .servers <<<"$mcp" >/dev/null && status="$(api GET status)" && jq -e .phase <<<"$status" >/dev/null && page="$(curl -fsS "$URL/action")"; }; then
    echo "FAIL: $1"; echo "    API の応答かページが読めない"; bad=1; return
  fi
  check "$1" "$(grep -cF -f <(printf '%s\n' "$2") <<<"$mcp$status$page" || true)" 0
}

# workerd は、認証局とサーバを1枚で兼ねた証明書を EkuError で断るので、分けて作る
printf 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:mcp.127.0.0.1.nip.io\nextendedKeyUsage=serverAuth\n' > "$WORK/leaf.cnf"
{
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=Yonabe check CA" -keyout "$WORK/ca.key" -out "$WORK/ca.pem"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=mcp.127.0.0.1.nip.io" -keyout "$WORK/key.pem" -out "$WORK/leaf.csr"
  openssl x509 -req -in "$WORK/leaf.csr" -CA "$WORK/ca.pem" -CAkey "$WORK/ca.key" -CAcreateserial -days 2 -extfile "$WORK/leaf.cnf" -out "$WORK/cert.pem"
} 2> "$WORK/openssl.log"
bun scripts/fake-oauth.ts "$FAKE_PORT" "$WORK/cert.pem" "$WORK/key.pem" > "$WORK/fake.log" 2>&1 & FAKE_PID=$!
bun scripts/fake-oauth.ts "$GFAKE_PORT" "$WORK/cert.pem" "$WORK/key.pem" google > "$WORK/gfake.log" 2>&1 & GFAKE_PID=$!
NODE_EXTRA_CA_CERTS="$WORK/ca.pem" node_modules/.bin/vite --port "$VITE_PORT" --strictPort > "$WORK/vite.log" 2>&1 & VITE_PID=$!
for i in $(seq 300); do api GET status 2>/dev/null | jq -e .phase >/dev/null 2>&1 && break; kill -0 "$VITE_PID" 2>/dev/null || { tail -20 "$WORK/vite.log" >&2; exit 2; }; sleep 2; done
fake | jq -e .clients >/dev/null; gfake | jq -e .clients >/dev/null
# 途中で止まった前の回の登録が残っていると、いまの偽物が知らないクライアントでつなぎ直そうとする
forget; before="$(api GET mcp | jq -c '.servers|length')"
servers="$(listed)"; [ -z "$(server gmail "$servers")$(server gmail-work "$servers")" ] || { echo "手元に gmail か gmail-work の登録がある。この台本が上書きするので、画面で消してから流す" >&2; exit 2; }

echo "## 画面の「つなぐ」から、サービスで許可して戻る"
ab set viewport 900 1000 >/dev/null
ab open "$URL/action" >/dev/null; until_js 'document.querySelector("#mcp-presets button")'
check "Notion のボタンがある" "$(js 'document.querySelector("#mcp-presets button").dataset.preset')" notion
js 'document.getElementById("mcp-section").scrollIntoView(); "ok"' >/dev/null; shot 1-before
js "document.getElementById('mcp-name').value='oauth-check'; document.getElementById('mcp-url').value='$FAKE/mcp'; 'ok'" >/dev/null
press '#mcp-add'; until_js 'document.getElementById("allow")'; shot 2-consent
check "サービスの画面に移り、道具を足していない" "$(ab get url | cut -d'?' -f1) $(api GET mcp | jq -c '.servers|length')" "$FAKE/authorize $before"
press '#allow'; until_js 'document.querySelector("#mcp-list li[data-server=oauth-check]")'; sleep 1; shot 3-connected
check "戻った画面に、ログインしたサーバが出る" "$(js '(({dataset:d})=>[d.auth,d.signIn,d.allowed,d.total,d.runs].join(" "))(document.querySelector("#mcp-list li[data-server=oauth-check]"))')" "oauth ok 2 3 false"
check "code と state は、URL に残らない" "$(ab get url)" "$URL/action"

echo "## 断ったとき"
js "document.getElementById('mcp-name').value='oauth-denied'; document.getElementById('mcp-url').value='$FAKE/mcp'; 'ok'" >/dev/null
press '#mcp-add'; until_js 'document.getElementById("deny")'; press '#deny'
until_js 'document.querySelector("main[data-code]")'; shot 4-denied
servers="$(listed)"
check "理由が出て、足されない" "$(js 'document.querySelector("main").dataset.code') $(server oauth-denied "$servers")" "mcp_oauth_denied "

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
not_shown "API の応答とページにも無い" "$values"

echo "## ログインが切れたとき"
fake '{"endGrants":true}' >/dev/null
check "更新したばかりのトークンが断られても、1分は更新しない" "$(tool fake-search | grep -c 'even after it was renewed') $(fake | jq .refreshes)" "1 1"
sleep 61
check "1分たつと更新を試し、ログインが切れたと伝える" "$(tool fake-search | grep -c 'has ended') $(fake | jq .refreshes)" "1 2"
check "それからは、認可サーバへ送らない" "$(tool fake-search | grep -c 'has ended') $(fake | jq .refreshes)" "1 2"
ab open "$URL/action" >/dev/null; until_js 'document.querySelector("#mcp-list li[data-sign-in=reconnect]")'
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

echo "## 登録を受けないサービスに、ID と secret を貼ってつなぐ"
GW2="https://mcp-gateway.internal/paste-check"
tool2() { docker exec -i -u node "$C" curl -sS -m 60 -X POST "$GW2" -H 'content-type: application/json' --data-binary @- <<<"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":{}}}" | jq -r '.result.content[0].text // .error.message'; }
ab open "$URL/action" >/dev/null; until_js 'document.querySelector("#mcp-presets button[data-preset=gmail]")'
press '#mcp-presets button[data-preset=gmail]'; until_js '!document.getElementById("mcp-client").hidden'
js 'document.getElementById("mcp-section").scrollIntoView(); "ok"' >/dev/null; shot 7-gmail-panel
check "Gmail のボタンは、Google の手順と戻り先の URL を出し、どこへも送らない" "$(js '(({dataset:d})=>[d.server,d.guide,document.getElementById("mcp-redirect").textContent,document.getElementById("mcp-google").hidden].join(" "))(document.getElementById("mcp-client"))') $(ab get url)" "gmail google $URL/action/oauth/callback false $URL/action"
press '#mcp-client-cancel'
js "document.getElementById('mcp-name').value='paste-check'; document.getElementById('mcp-url').value='$GFAKE/mcp'; 'ok'" >/dev/null
press '#mcp-add'; until_js '!document.getElementById("mcp-client").hidden && document.getElementById("mcp-client").dataset.server === "paste-check"'; shot 8-paste-panel
servers="$(listed)"
check "登録を受けないと分かると、ID と secret の欄を出し、Google の手順は出さない" "$(js '[document.getElementById("mcp-client").dataset.guide, document.getElementById("mcp-google").hidden].join("|")') $(server paste-check "$servers")" "|true "
made="$(gfake "{\"makeClient\":{\"redirect\":\"$URL/action/oauth/callback\"}}")"; CID="$(jq -r .id <<<"$made")"; CSECRET="$(jq -r .secret <<<"$made")"
js "document.getElementById('mcp-client-id').value='$CID'; document.getElementById('mcp-client-secret').value='$CSECRET'; 'ok'" >/dev/null
press '#mcp-client-connect'; until_js 'document.getElementById("allow")'; shot 9-paste-consent
press '#allow'; until_js 'document.querySelector("#mcp-list li[data-server=paste-check]")'; sleep 1; shot 10-paste-connected
check "貼った client でつながり、読むだけの道具だけが許される" "$(js '(({dataset:d})=>[d.auth,d.signIn,d.allowed,d.total].join(" "))(document.querySelector("#mcp-list li[data-server=paste-check]"))') $(gfake | jq -c '[.clients,.exchanges]')" "oauth ok 2 3 [1,1]"
check "コンテナの中から、読むだけの道具を呼べる" "$(tool2 fake-search)" "found by fake-search"
gfake '{"expireAccess":true}' >/dev/null; tool2 fake-search > "$WORK/paste-1"; renewed_at=$SECONDS
gvalues="$(curl -sS --cacert "$WORK/ca.pem" "$GFAKE/control?values=1" | jq -r '.values[]')"
check "探す値に、貼った secret が入っている" "$(grep -cxF "$CSECRET" <<<"$gvalues")" 1
hits=""; while read -r v; do hits+="$(printf '%s\n' "$v" | scripts/container-scan.sh "$C")"; done <<<"$gvalues"
check "貼った secret とトークンは、コンテナのファイルにもプロセスにも無い" "$hits" ""
not_shown "貼った secret とトークンは、API の応答とページにも無い" "$gvalues"
# 更新したばかりのトークンが断られると、1分は更新しない。その1分を空けてから、もう1回切らす
sleep $(( 61 - (SECONDS - renewed_at) > 0 ? 61 - (SECONDS - renewed_at) : 0 ))
gfake '{"expireAccess":true}' >/dev/null; tool2 fake-search > "$WORK/paste-2"
check "2回切れても、同じ refresh token で更新して答える" "$(cat "$WORK"/paste-* | sort | uniq -c | tr -s ' ') $(gfake | jq -c '[.refreshes,.grants[0].dead]')" " 2 found by fake-search [2,false]"
press '#mcp-list li[data-server=paste-check] button[data-action=reconnect]'; until_js 'document.getElementById("allow")'
check "つなぎ直すときは、ID と secret を聞かずにサービスの画面に移る" "$(ab get url | cut -d'?' -f1)" "$GFAKE/authorize"
press '#allow'; until_js 'document.querySelector("#mcp-list li[data-server=paste-check][data-sign-in=ok]")'
check "つなぎ直した後も呼べ、クライアントは増えない" "$(tool2 fake-search) $(gfake | jq .clients)" "found by fake-search 1"
press '#mcp-list li[data-server=paste-check] button[data-action=delete]'; until_js '!document.querySelector("#mcp-list li[data-server=paste-check]")'
check "消すと、サービスの側のログインを取り消す" "$(gfake | jq -c '[.revoked,.grants[-1].dead]')" '[1,true]'

echo "## Gmail をつないだ後に、別のアカウントをつなぐ"
# ボタンから先は本物の Google に移るので、名前を見る所で止めるか、ページの中で fetch を差し替える。つなぐのは、下の欄から偽物へ
client_panel() { # <名前>
  js "document.getElementById('mcp-name').value='$1'; document.getElementById('mcp-url').value='$GFAKE/mcp'; 'ok'" >/dev/null
  press '#mcp-add'; until_js "!document.getElementById('mcp-client').hidden && document.getElementById('mcp-client').dataset.server === '$1'"
}
allow_client() { # <名前>
  press '#mcp-client-connect'; until_js 'document.getElementById("allow")'; press '#allow'
  until_js "document.querySelector('#mcp-list li[data-server=$1][data-sign-in=ok]')"; sleep 1
}
tool_of() { docker exec -i -u node "$C" curl -sS -m 60 -X POST "https://mcp-gateway.internal/$1" -H 'content-type: application/json' --data-binary @- <<<'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fake-search","arguments":{}}}' | jq -r '.result.content[0].text // .error.message'; }
name_ok() { js "(()=>{const i=document.getElementById('mcp-client-name'); i.value='$1'; i.dispatchEvent(new Event('input')); return String(i.form.noValidate || i.checkValidity())})()"; }
ab open "$URL/action" >/dev/null; until_js 'document.querySelector("#mcp-presets button")'
made="$(gfake "{\"makeClient\":{\"redirect\":\"$URL/action/oauth/callback\"}}")"; gvalues+=$'\n'"$(jq -r .secret <<<"$made")"
client_panel gmail
js "document.getElementById('mcp-client-from').value=''; document.getElementById('mcp-client-from').onchange(); document.getElementById('mcp-client-id').value='$(jq -r .id <<<"$made")'; document.getElementById('mcp-client-secret').value='$(jq -r .secret <<<"$made")'; 'ok'" >/dev/null
allow_client gmail; clients="$(gfake | jq .clients)"
js 'document.getElementById("mcp-section").scrollIntoView(); "ok"' >/dev/null; shot 11-gmail-connected
check "gmail をつないだ後も、Gmail のボタンがある" "$(js 'String(Boolean(document.querySelector("#mcp-presets button[data-preset=gmail]")))')" true
press '#mcp-presets button[data-preset=gmail]'; until_js '!document.getElementById("mcp-client").hidden'; shot 12-second-gmail-panel
check "名前の欄に続きを打つ形で入り、Google の手順が出て、どこへも送らない" "$(js '[document.getElementById("mcp-client-name").value,document.activeElement.id,document.getElementById("mcp-client").dataset.guide,document.getElementById("mcp-client-name-field").hidden].join(" ")') $(ab get url)" "gmail- mcp-client-name google false $URL/action"
check "続きの無い名前と、いまある名前では送れない" "$(name_ok gmail-) $(name_ok gmail) $(name_ok gmail-work)" "false false true"
press '#mcp-client-cancel'
client_panel gmail-work; shot 13-same-client
check "前に貼ったクライアントを使うのが初めの選択で、ID と secret を聞かない" "$(js '[document.getElementById("mcp-client-from").value,document.getElementById("mcp-client").dataset.client,document.getElementById("mcp-client-new").hidden,document.getElementById("mcp-client").checkValidity()].join(" ")')" "gmail same true true"
allow_client gmail-work
js 'document.getElementById("mcp-section").scrollIntoView(); "ok"' >/dev/null; shot 14-two-accounts
check "1つ目のログインを残したまま、2つ並ぶ" "$(api GET mcp | jq -c '[.servers[]|select(.name|startswith("gmail"))|[.name,.signIn.state]]') $(gfake | jq -c '[.revoked,[.grants[1:][]|.dead]]')" '[["gmail","ok"],["gmail-work","ok"]] [1,[true,false,false]]'
check "クライアントは増えない" "$(gfake | jq .clients)" "$clients"
check "コンテナの中から、どちらの道具も呼べる" "$(tool_of gmail) / $(tool_of gmail-work)" "found by fake-search / found by fake-search"
press '#mcp-list li[data-server=gmail-work] button[data-action=delete]'; until_js '!document.querySelector("#mcp-list li[data-server=gmail-work]")'
check "片方を消しても、もう片方は呼べる" "$(tool_of gmail-work | grep -c 'no such MCP server') $(tool_of gmail)" "1 found by fake-search"
press '#mcp-list li[data-server=gmail] button[data-action=delete]'; until_js '!document.querySelector("#mcp-list li[data-server=gmail]")'

echo "## 本物の Gmail の URL が1つある画面（fetch を差し替え、外へは送らない）"
js '(()=>{window.sent=[];const real=window.fetch;window.fetch=async(p,i)=>{if(p==="/action/api/mcp/connect"){window.sent.push(JSON.parse(i.body));return Response.json({error:"stopped by the check",code:"x"},{status:400})}if(p==="/action/api/mcp")return Response.json({servers:[{name:"gmail",url:"https://gmailmcp.googleapis.com/mcp/v1self",auth:"oauth",savedAt:Date.now(),runs:false,tools:[],signIn:{state:"ok",reason:null}}],calls:[]});return real(p,i)};loadMcp();return "ok"})()' >/dev/null
until_js 'document.querySelector("#mcp-list li[data-server=gmail]")'; ab click '#mcp-presets button[data-preset=gmail]' >/dev/null; shot 15-gmail-same-client
ab click '#mcp-client-connect' >/dev/null; sleep 1
check "名前の続きを打つまで、つなぐを押しても送らない" "$(js 'String(window.sent.length)+" "+document.activeElement.id')" "0 mcp-client-name"
ab fill '#mcp-client-name' gmail-work >/dev/null; ab click '#mcp-client-connect' >/dev/null; sleep 1
check "名前を打って押すと、写す元の名前だけを送る" "$(js 'JSON.stringify(window.sent)')" '[{"name":"gmail-work","url":"https://gmailmcp.googleapis.com/mcp/v1self","clientFrom":"gmail"}]'
ab select '#mcp-client-from' '' >/dev/null; shot 16-gmail-other-client
check "別のクライアントを選ぶと、ID と secret の欄と、2つの作り方が出る" "$(js '[document.getElementById("mcp-client").dataset.client,document.getElementById("mcp-client-new").hidden,document.querySelectorAll("#mcp-google details").length,document.getElementById("mcp-client").checkValidity()].join(" ")')" "new false 2 false"
js 'document.querySelector("#mcp-google details").open=true; document.getElementById("mcp-client").scrollIntoView(); "ok"' >/dev/null; shot 17-google-steps
values+=$'\n'"$gvalues"
check "Worker が vite に出したログに、トークンと貼った secret が無い" "$(grep -cF -f <(printf '%s\n' "$values") "$WORK/vite.log" || true)" 0
check "Worker が vite に出したログに、code の付いた URL が無い" "$(grep -cE '[?&]code=' "$WORK/vite.log" || true)" 0
[ -z "$OUT" ] || { fake > "$OUT/fake-service.json"; gfake > "$OUT/fake-google-service.json"; }
if [ "$bad" = 0 ]; then echo PASS; else echo FAIL; exit 1; fi
finish
