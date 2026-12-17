#!/usr/bin/env bash
# 会話ごとにコンテナを分けるための振り分け（lib/routing.ts、lib/relay.ts、client/environment.js）と、止まった台の画面（lib/unit-page.ts、client/unit.js）を、
# 本物の t3 2台と、本物のブラウザで確かめる。t3 の版を上げるときと、上の5つを変えたときに流す。
# 中継（scripts/routing-relay.ts）は Worker と同じ relay() を通す。台帳と止まった台は偽物で、モデルも偽の Messages API なので、鍵は要らず、課金もされない。
#   scripts/routing-check.sh [画像と記録の置き場]             イメージ yonabe:routing をビルドしてから確かめる
#   IMAGE=<イメージ> scripts/routing-check.sh [置き場]        今あるイメージで確かめる
# Docker と agent-browser が要る。起こしたものは、終わったときに自分の分だけ消す。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-}"
[ -n "${IMAGE:-}" ] || { IMAGE=yonabe:routing; docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null; }
NAME="yonabe-routing-$$"
W=$(mktemp -d); LOG="$W/relay.jsonl"; RELAY=
cleanup() {
  local code=$?
  [ -z "$RELAY" ] || kill "$RELAY" 2>/dev/null || true
  docker rm -f "$NAME-a" "$NAME-b" >/dev/null 2>&1 || true
  for s in "$NAME" "$NAME-nocache"; do agent-browser --session "$s" close >/dev/null 2>&1 || true; done
  rm -rf "$W"
  # bash 3.2 は set -u で止まったとき、EXIT の trap の最後の終了コードを返す。保たないと、途中で止まっても 0 になる
  exit "$code"
}
trap cleanup EXIT

free_port() { bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)'; }
PORT=$(free_port); SOLO=$(free_port); MODEL=$(free_port); O="http://localhost:$PORT"
EC=$(bun -e 'console.log(crypto.randomUUID())')
for n in a b; do
  docker run -d --platform linux/amd64 --memory 4g --name "$NAME-$n" -p 127.0.0.1::3780 -e ANTHROPIC_BASE_URL="http://host.docker.internal:$MODEL" -e ANTHROPIC_API_KEY=fake -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$IMAGE" >/dev/null
  docker exec -u root "$NAME-$n" sh -c 'mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt'
  docker exec "$NAME-$n" /opt/agent-cloud/start-t3.sh >/dev/null
done
at() { docker port "$NAME-$1" 3780/tcp | head -1 | sed 's/.*://'; }
for n in a b; do
  for ((i = 0; i < 120; i++)); do curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:$(at $n)/" && break; sleep 1; done
  (umask 077; docker exec "$NAME-$n" t3 auth session issue --token-only --ttl 1h --label routing >"$W/bearer-$n")
done
bun scripts/routing-relay.ts "$PORT" "$SOLO" "$MODEL" "$LOG" "a=$(at a):$W/bearer-a" "b=$(at b):$W/bearer-b" "c=stopped:$EC" >"$W/relay.log" 2>&1 &
RELAY=$!; disown
for ((i = 0; i < 120; i++)); do grep -qs ready "$W/relay.log" && break; sleep 0.25; done
grep -qs ready "$W/relay.log" || { echo "中継が起きない"; cat "$W/relay.log"; exit 1; }
path_of() { # <a か b> で会話を1つ起こし、画面の道を出す
  docker exec "$NAME-$1" t3 project add /home/node/work/demo >/dev/null
  echo "hello from $1" | docker exec -i "$NAME-$1" t3 thread start /home/node/work/demo - --title "check $1" --provider claudeAgent --model claude-haiku-5-5 --wait --json | jq -r .threadId >"$W/thread-$1"
  echo "/$(curl -sf "http://127.0.0.1:$(at "$1")/.well-known/t3/environment" | jq -r .environmentId)/$(jq -rR @uri "$W/thread-$1")"
}
TA=$(path_of a); TB=$(path_of b); EA=$(cut -d/ -f2 <<<"$TA"); EB=$(cut -d/ -f2 <<<"$TB")

FAILED=0; SESSION=$NAME
ab() { agent-browser --session "$SESSION" "$@" 2>/dev/null; }
js() { printf '%s' "$1" | ab eval --stdin; }
is() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "NG   $1: $2（期待 $3）"; FAILED=1; fi; }
see() { is "$1" "$(js "$2" | jq -r 'tostring')" "${3-true}"; }
until_js() { local i; for ((i = 0; i < 60; i++)); do [ "$(js "!!($1)")" = true ] && return 0; sleep 0.25; done; echo "NG   待っても来ない: $1"; FAILED=1; }
FROM=0
from_here() { FROM=$(wc -l <"$LOG"); }
new() { tail -n "+$((FROM + 1))" "$LOG" | jq -rs "$1"; }
pages() { new '[.[]|select(.dest=="document")|"\(.to):\(.by)"]|join(" ")'; }
sockets() { new '[.[]|select(.ws)|"\(.to):\(.by)"]|unique|join(" ")'; }
says() { echo "document.body.innerText.includes('hello from $1')"; }
BOX="document.querySelector('[data-testid=composer-editor]')"
until_connected() { local i; for ((i = 0; i < 60; i++)); do [ -n "$(sockets)" ] && { until_js "$BOX"; return 0; }; sleep 0.25; done; echo "NG   /ws につながらない"; FAILED=1; }
go() { js "location.href='$1';1" >/dev/null; sleep 1; }
write() { js "$BOX.focus();document.execCommand('insertText',false,'$1');1" >/dev/null; sleep 1; }
shot() { [ -z "$OUT" ] || { mkdir -p "$OUT"; ab screenshot "$OUT/$1.png" >/dev/null; }; }

echo "== 引数が落ちない"
ab open "$O/__check/selftest?from=chrome" >/dev/null
for ((i = 0; i < 60; i++)); do grep -q '"check":"late"' "$LOG" && break; sleep 0.25; done
is "fetch、XHR、WebSocket の検査が全部通る" "$(jq -r 'select(.check=="result").body|fromjson|to_entries|map(select(.value!=true)|"\(.key)=\(.value)")|join(" ")' "$LOG")" ""
is "検査の数" "$(jq -r 'select(.check=="result").body|fromjson|length' "$LOG")" 16
is "別のホストへは何も付けず、preflight も増えない" "$(jq -rs '[.[]|select(.check=="other")|"\(.method) \(.header) \(.query)"]|join(",")' "$LOG")" "GET null null,POST null null"
is "keepalive の要求が、画面を離れた後も印つきで届く" "$(jq -r 'select(.check=="late")|"\(.header) \(.body)"' "$LOG")" "$EA bye"

is "t3 の HTML は、charset をヘッダーで伝える（スクリプトは meta charset より前に入る）" "$(curl -s -o /dev/null -w '%{content_type}' "http://127.0.0.1:$(at a)/")" "text/html; charset=utf-8"
NOW=$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S GMT')
conditional() { # t3 の <道> へ、前の応答の ETag と Last-Modified（無ければ * と今の時刻）で条件付きの GET を送る。status と、ETag か Last-Modified が付いたかを出す
  local u="http://127.0.0.1:$(at a)$1" tag since
  curl -s -o /dev/null -D "$W/head" "$u"
  tag=$(grep -i '^etag:' "$W/head" | cut -d' ' -f2- | tr -d '\r' || true); since=$(grep -i '^last-modified:' "$W/head" | cut -d' ' -f2- | tr -d '\r' || true)
  echo "$(curl -s -o /dev/null -w '%{http_code}' -H "If-None-Match: ${tag:-*}" -H "If-Modified-Since: ${since:-$NOW}" "$u") $([ -n "$tag$since" ] && echo validators || echo none)"
}
ASSET=$(curl -s "http://127.0.0.1:$(at a)/" | grep -oE '/assets/[^"]+\.js' | head -1 || true)
is "t3 の /assets/ は、条件付きの GET に 304 を返す（下の2つの確かめ方が空振りしない）" "$(conditional "$ASSET")" "304 validators"
is "t3 の画面の HTML は、条件付きの GET にも 200 を返し、ETag も Last-Modified も付けない（/）" "$(conditional /)" "200 none"
is "t3 の画面の HTML は、条件付きの GET にも 200 を返し、ETag も Last-Modified も付けない（/draft/x）" "$(conditional /draft/x)" "200 none"

echo "== 振り分けない導入（台帳の environments に main しか無い）"
served() { # <中継の port> の <道> の画面の status と、足したもの
  local s; s=$(curl -s -o "$W/page" -D "$W/head" -w '%{http_code}' -H 'accept: text/html' -H 'sec-fetch-dest: document' "http://127.0.0.1:$1$2")
  echo "$s pin=$(grep -q pinEnvironment "$W/page" && echo yes || echo no) cookie=$(grep -qi '^set-cookie: *yonabe-env=' "$W/head" && echo yes || echo no) chat=$(grep -q '/yonabe/chat.js' "$W/page" && echo yes || echo no)"
}
for p in / "$TA"; do
  [ "$p" = / ] && where=/ || where="A の会話"
  is "振り分ける中継は、画面にスクリプトと Cookie を足す（${where}）" "$(served "$PORT" "$p")" "200 pin=yes cookie=yes chat=yes"
  is "main だけの中継は、画面にスクリプトも Cookie も足さない（${where}）" "$(served "$SOLO" "$p")" "200 pin=no cookie=no chat=yes"
done

echo "== 移る、戻る"
from_here; ab open "$O$TA" >/dev/null; until_js "$(says a)"; until_connected
is "A の会話は A から出て、A につながる" "$(pages) / $(sockets)" "a:path / a:query"; shot 1-a
from_here; go "$TB"; until_js "$(says b)"; until_connected
is "B の会話へ移る" "$(pages) / $(sockets)" "b:path / b:query"; shot 2-b
from_here; ab back >/dev/null; until_js "$(says a)"; until_connected
is "戻ると A につながる" "$(sockets)" "a:query"
see "戻った後の控えと Cookie は A" "[sessionStorage.getItem('yonabe-env'),document.cookie.includes('yonabe-env=$EA')].join()" "$EA,true"

echo "== 2つのタブ、つなぎ直し"
from_here; ab tab new --label two "$O$TB" >/dev/null; until_js "$(says b)"; until_connected
see "Cookie は後から開いた B" "document.cookie.includes('yonabe-env=$EB')"
ab tab t1 >/dev/null; js "document.cookie='yonabe-env=$EB; Path=/; SameSite=Lax'" >/dev/null
from_here; is "A のタブの WebSocket を切る" "$(curl -s "$O/__check/drop?to=a")" 1; until_connected; sleep 2
is "A のタブは、Cookie が B でも A につなぎ直す" "$(sockets)" "a:query"
write "second message"; ab press Enter >/dev/null
until_js "document.body.innerText.split('reply from the fake model').length>2"; shot 3-a-reconnected
is "つなぎ直した後に送った文は、A の会話に入る" "$(docker exec "$NAME-a" t3 thread show "$(cat "$W/thread-a")" | grep -c "second message")" 1

echo "== 開き直す"
ab tab two >/dev/null; from_here; go "/"; until_js "location.pathname.startsWith('/draft/')"; until_connected
is "B のタブで開いた新しい会話は B" "$(sockets)" "b:query"
write "draft in b"
printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' | base64 -d >"$W/dot.png"
from_here; js "document.cookie='yonabe-env=$EA; Path=/; SameSite=Lax'" >/dev/null; ab upload 'input[type=file]' "$W/dot.png" >/dev/null; sleep 3
is "下書きの添付は、Cookie が A でも B へ上がる" "$(new '[.[]|select(.path|startswith("/api/attachments/upload/"))|"\(.to) \(.by) \(.status)"]|join(",")')" "b header 204"
from_here; curl -s "$O/__check/delay?ms=2500" >/dev/null
js "document.cookie='yonabe-env=$EA; Path=/; SameSite=Lax';location.reload();1" >/dev/null; sleep 7; until_connected
curl -s "$O/__check/delay?ms=0" >/dev/null
is "別のタブが Cookie を A に変えていても、1回の読み直しで B に戻る" "$(pages) / $(sockets)" "a:cookie b:cookie / b:query"
is "読み直しを待つ間、前の画面の t3 は動き出さない" "$(new '. as $l|[range(length)|select($l[.].dest=="document")] as $d|[$l[$d[0]:$d[1]][]|select(.ws or (.dest=="empty" and (.path|startswith("/api/observability/")|not)))|.path]|unique|join(" ")')" ""
see "下書きが残っている" "$BOX.innerText.includes('draft in b')"; shot 4-b-draft
from_here; go "$TA"; until_js "$(says a)"; go "$TB"; until_js "$(says b)"
js "document.querySelector('button[aria-label=\"New thread\"]').click();1" >/dev/null; until_js "location.pathname.startsWith('/draft/')"
from_here; ab reload >/dev/null; sleep 2; until_connected
is "A から移った後の再読み込みは、前の Referer が残っていても B を開く" "$(pages) / $(sockets)" "b:cookie / b:query"

echo "== 読み込み直しが繰り返されない"
GONE=$(bun -e 'console.log(crypto.randomUUID())')
from_here; js "sessionStorage.setItem('yonabe-env','$GONE');document.cookie='yonabe-env=$EA; Path=/; SameSite=Lax';location.reload();1" >/dev/null; sleep 8
is "控えのコンテナがもう無いとき、読み込みは2回で止まり、入口を開く" "$(pages) / $(sockets)" "a:cookie a:entry / a:query"
from_here; ab reload >/dev/null; sleep 4; is "その後の再読み込みは1回" "$(pages)" "a:cookie"
from_here; ab open "$O/$GONE/t" >/dev/null; is "一覧に無い id の会話は「無い」と返る" "$(new '.[]|select(.dest=="document")|"\(.to) \(.by) \(.status)"')" "null path 404"

echo "== 止まった台の会話"
docs() { new '[.[]|select(.dest=="document")|"\(.to) \(.status) \(.phase)"]|join(",")'; }
calls() { new '[.[]|select(.unit)|[.unit, .phase]|map(select(.))|join(":")]|join(" ")'; }
UNIT="document.querySelector('main[data-unit-phase]')"
from_here; ab open "$O/$EC/t" >/dev/null; until_js "$UNIT"
is "止まった台の会話を開くと、中継は台を起こさずに止まった台の画面を返す" "$(docs) / $(calls)" "c 503 stopped / "
see "画面は止まった台の画面で、「起こす」が出る" "[$UNIT.dataset.unitPhase,document.getElementById('start').hidden].join()" "stopped,false"
from_here; js "document.getElementById('start').click();1" >/dev/null
until_js "document.querySelector('main[data-unit-phase=waited]')"; sleep 8
is "起きたと聞いて1回だけ読み込み直し、中継がまだ起動中の画面を返すと、もう読み込み直さない" "$(docs) / $(calls)" "c 503 starting / start view:running view:running"
see "待つのをやめて、読み込み直すボタンを出す" "[$UNIT.dataset.unitPhase,document.getElementById('reload').hidden,document.getElementById('start').hidden].join()" "waited,false,true"; shot 5-c-waited

echo "== 下書きへ戻る（ブラウザが画面を残していないとき）"
SESSION="$NAME-nocache"; export AGENT_BROWSER_ARGS="--disable-features=BackForwardCache"
ab open "$O$TA" >/dev/null; until_js "$(says a)"
from_here; go "/"; until_js "location.pathname.startsWith('/draft/')"; until_connected; write "draft in a"
go "$TB"; until_js "$(says b)"
from_here; ab back >/dev/null; sleep 2; until_connected
is "B の会話から A の下書きへ戻ると、A につながる" "$(pages) / $(sockets)" "b:cookie a:cookie / a:query"
see "下書きが残っている" "$BOX.innerText.trim()" "draft in a"

echo "== 全部の要求"
FROM=0
is "t3 に渡した要求に、印が1つも残っていない" "$(new 'map(select(.left))|[length>100, (map(select(.left.header or .left.query))|length)]|join(" ")')" "true 0"
is "t3 の画面の WebSocket と fetch は、全部が印で決まる" "$(new '[.[]|select(.ws or .dest=="empty")|select(.by!="query" and .by!="header")|.path]|unique|join(" ")')" ""
[ -z "$OUT" ] || cp "$LOG" "$OUT/relay.jsonl"
[ "$FAILED" = 0 ] && echo "全部通った" || exit 1
