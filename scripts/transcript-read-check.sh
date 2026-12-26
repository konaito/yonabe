#!/usr/bin/env bash
# 止まった台の会話を写しから読む画面（lib/transcript-view.ts、client/transcript.js、lib/relay.ts）を、本物の t3 1台と本物のブラウザで確かめる。
# 会話を作り、書き出し、コンテナを止め、止めたまま読み、「起こして続ける」で同じ会話に続きを送る。t3 の版を上げるときと、上の3つを変えたときに流す。
# 中継（scripts/transcript-read-server.ts）は Worker と同じ relay() を通す。台帳と R2 は偽物で、モデルも偽の Messages API なので、鍵は要らず、課金もされない。
#   scripts/transcript-read-check.sh [画像と記録の置き場]             イメージ action:transcript をビルドしてから確かめる
#   IMAGE=<イメージ> scripts/transcript-read-check.sh [置き場]        今あるイメージで確かめる
# Docker と agent-browser が要る。起こしたものは、終わったときに自分の分だけ消す。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
OUT="${1:-}"
[ -n "${IMAGE:-}" ] || { IMAGE=action:transcript; docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null; }
C="action-transcript-$$"
W=$(mktemp -d); LOG="$W/relay.jsonl"; PIDS=()
cleanup() {
  for p in ${PIDS[@]+"${PIDS[@]}"}; do kill "$p" 2>/dev/null || true; done
  docker rm -f "$C" >/dev/null 2>&1 || true
  agent-browser --session "$C" close >/dev/null 2>&1 || true
  rm -rf "$W"
}
on_exit cleanup

free_port() { bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop(true)'; }
ready() { local i; for ((i = 0; i < 240; i++)); do grep -qs ready "$1" && return 0; sleep 0.25; done; echo "$2が起きない"; cat "$1"; exit 1; }
PORT=$(free_port); FAST=$(free_port); MODEL=$(free_port); O="http://localhost:$PORT"
bun scripts/transcript-model.ts "$MODEL" >"$W/model.log" 2>&1 &
PIDS+=($!); disown
docker run -d --platform linux/amd64 --memory 4g --name "$C" -p 127.0.0.1::3780 -e ANTHROPIC_BASE_URL="http://host.docker.internal:$MODEL" -e ANTHROPIC_API_KEY=fake -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$IMAGE" >/dev/null
docker exec -u root "$C" sh -c 'mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt'
docker exec "$C" sh -c 'mkdir -p ~/work/demo && cd ~/work/demo && git init -q -b main && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init'
docker exec "$C" /opt/agent-cloud/start-t3.sh >/dev/null
docker exec "$C" sh -c 'i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 240 ] && exit 1; sleep 0.5; done'
ready "$W/model.log" 偽のモデル
docker exec "$C" t3 project add /home/node/work/demo >/dev/null
start() { echo "SCN:$1 go" | docker exec -i "$C" t3 thread start /home/node/work/demo - --title "check $1" --provider claudeAgent --model claude-haiku-5-5 --json "${@:2}" | jq -r .threadId; }
start edit --wait >"$W/edit"
docker exec "$C" node -e 'const fs=require("fs"),f="/home/node/.t3/userdata/settings.json";let s={};try{s=JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){if(e.code!=="ENOENT")throw e}fs.writeFileSync(f,JSON.stringify({...s,defaultRuntimeMode:"approval-required"}))'; sleep 1
start ask >"$W/ask" & start approve >"$W/approve" & wait
docker cp -q scripts/transcript-export.mjs "$C:/tmp/transcript-export.mjs"
(umask 077; docker exec "$C" t3 auth session issue --token-only --ttl 1h --label transcript >"$W/bearer")
export_all() { T3_BEARER=$(cat "$W/bearer") docker exec -e T3_BEARER "$C" node /tmp/transcript-export.mjs 2>"$W/export.log" >"$W/copies.json"; }
waits() { jq -e --arg t "$(cat "$W/$1")" --arg k "$2" 'any(.[]; .thread==$t and any(.view.projection.turnItems[]; .type==$k and .status=="waiting"))' "$W/copies.json" >/dev/null; }
asked() { waits ask user_input_request && waits approve approval_request; }
for ((i = 0; i < 60; i++)); do export_all && asked && break; sleep 1; done
asked || { echo "質問と承認の会話を作れない"; cat "$W/export.log"; exit 1; }
docker stop -t 5 "$C" >/dev/null
bun scripts/transcript-read-server.ts "$PORT" "$W/copies.json" "$C" "$LOG" >"$W/relay.log" 2>&1 &
PIDS+=($!); disown
RETRY_MS=2000 bun scripts/transcript-read-server.ts "$FAST" "$W/copies.json" "$C" "$W/fast.jsonl" >"$W/fast.log" 2>&1 &
PIDS+=($!); disown
ready "$W/relay.log" 中継; ready "$W/fast.log" つなぎ直しの中継
E=$(jq -r '.[0].env' "$W/copies.json")
path_of() { echo "/$E/$(jq -rR @uri "$W/$1")"; }

FAILED=0
ab() { agent-browser --session "$C" --args "--lang=en-US,--accept-lang=en-US" "$@" 2>/dev/null; }
js() { printf '%s' "$1" | ab eval --stdin; }
is() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "NG   $1: $2（期待 $3）"; FAILED=1; fi; }
see() { is "$1" "$(js "$2" | jq -r 'tostring')" "${3-true}"; }
until_js() { local i; for ((i = 0; i < ${2:-60}; i++)); do [ "$(js "!!($1)")" = true ] && return 0; sleep 0.25; done; echo "NG   待っても来ない: $1"; FAILED=1; }
shot() { [ -z "$OUT" ] || { mkdir -p "$OUT"; ab screenshot "$OUT/$1.png" >/dev/null; }; }
said() { echo "document.querySelector('#root').innerText.includes('$1')"; }
press() { js "(()=>{const b=[...document.querySelectorAll('#root button,#root [role=button]')].filter(b=>$1.test(b.innerText.trim())&&b.getAttribute('aria-expanded')==='false');b.reverse().forEach(b=>b.click());return b.length})()"; }
BAR="document.getElementById('action-read')"
running() { docker inspect -f '{{.State.Running}}' "$C"; }

echo "== 止まったまま読む"
ab open "$O$(path_of edit)" >/dev/null; until_js "$(said 'Finished the edit.')"
is "会話の URL から写しの画面へ移る" "$(js 'location.pathname' | jq -r .)" /guest
see "写しの時刻が出る" "Number($BAR.dataset.copiedAt)>0&&$BAR.dataset.phase" stopped
see "t3 の期限と「持ち主が承認する」の文は見えない" "[...document.querySelectorAll('#root header>span.tabular-nums,#root form p')].filter(e=>getComputedStyle(e).visibility!=='hidden').length" 0
until_js "[...document.querySelectorAll('#root button')].some(b=>/^Worked for/.test(b.innerText))"
press '/^Worked for/' >/dev/null; until_js "[...document.querySelectorAll('#root button')].some(b=>/^Ran /.test(b.innerText))"
press '/^Ran /' >/dev/null; until_js "$(said notes.md)"
is "開ける行はコマンドが1つと編集が2つ" "$(press '/^echo first-line|notes\.md/')" 3
until_js "$(said '+line two edited')"; until_js "$(said 30)"
see "行を開くと、編集の diff が読める" "['+line one','-line two','+line two edited'].every(x=>document.querySelector('#root').innerText.includes(x))"
see "行を開くと、コマンドの出力が読める" "/\\n29\\n30\\n/.test(document.querySelector('#root').innerText)"
shot 1-read

echo "== 送る欄は断る"
js "document.querySelector('#root textarea').focus();document.execCommand('insertText',false,'keep this text');1" >/dev/null; ab press Enter >/dev/null
until_js "document.querySelector('#root form [role=alert]')"
see "理由を出し、書いた文を残す" "[document.querySelector('#root textarea').value,document.querySelector('#root form [role=alert]').innerText.includes('Start and continue')].join()" "keep this text,true"
shot 2-refused

echo "== 質問の途中で止まった会話"
ab open "$O$(path_of ask)" >/dev/null; until_js "$(said 'Which color?')"
see "2つの質問と選択肢が全部読める" "['Which color? (Red / Blue)','Which size? (Small / Large)'].every(x=>document.querySelector('#root').innerText.includes(x))"
see "質問の途中で止まったと出る" "$BAR.innerText.includes('waiting for your answer')"
shot 3-question
ab open "$O$(path_of approve)" >/dev/null; until_js "$(said 'touch approved.txt')"
see "承認の途中で止まったと出て、何の承認かが読める" "$BAR.innerText.includes('waiting for your approval')"
shot 4-approval

echo "== 要求の数"
is "コンテナは止まったまま" "$(running)" false
is "止まっている間に、コンテナと起動の口へ1度も送っていない" "$(jq -rs '[.[]|select(.ws or .api or ((.asked//[])|index("container")))]|length' "$LOG")" 0

echo "== 開いたままのタブのつなぎ直し（1日の間隔を2秒に縮めて見る）"
ab open "http://localhost:$FAST$(path_of edit)" >/dev/null; until_js "$(said 'Finished the edit.')"
again() { jq -rs '[.[]|select(.path=="/api/guest/stream" and .last)]' "$W/fast.jsonl"; }
for ((i = 0; i < 60; i++)); do [ "$(again | jq length)" -ge 2 ] && break; sleep 0.5; done
is "つなぎ直しは、台帳も写しも読まずに200で返る" "$(again | jq -r '(length>=2) and all(.[]; .status==200 and .asked==[])')" true
see "つなぎ直した後も、会話が残っている" "$(said 'Finished the edit.')&&!document.body.innerText.includes('has ended')"

echo "== t3 の公式の /guest"
ab open "$O/guest?share=$(jq -rR '"official."+(@uri|@uri)' "$W/edit")" >/dev/null; until_js "$(said 'Finished the edit.')"
press '/^Worked for/' >/dev/null; until_js "[...document.querySelectorAll('#root button')].some(b=>/^Ran /.test(b.innerText))"
press '/^Ran /' >/dev/null; until_js "$(said notes.md)"; is "公式の画面で、編集の行を2つ開けた" "$(press '/notes\.md/')" 2; sleep 2
see "公式の画面はまだ編集の diff を出さない（出すようになったら、lib/transcript-view.ts の editRow を外せる）" "$(said '+line two edited')" false

echo "== 起こして続ける"
ab open "$O$(path_of edit)" >/dev/null; until_js "$BAR"
js "$BAR.querySelector('button').click();1" >/dev/null
see "押すと起動中になり、もう押せない" "[$BAR.dataset.phase,$BAR.querySelector('button').disabled].join()" "starting,true"
until_js "location.pathname!=='/guest'&&document.querySelector('[data-testid=composer-editor]')" 480
is "同じ会話の普通の画面へ移る" "$(js 'decodeURIComponent(location.pathname)' | jq -r .)" "/$E/$(cat "$W/edit")"
until_js "$(said 'Finished the edit.')"
js "document.querySelector('[data-testid=composer-editor]').focus();document.execCommand('insertText',false,'carry on');1" >/dev/null; sleep 1; ab press Enter >/dev/null
until_js "$(said 'Carried on after the start.')" 240; shot 5-continued
is "起こした回数" "$(jq -rs '[.[]|select(.api=="start")]|length' "$LOG")" 1
ab open "$O$(path_of ask)" >/dev/null; until_js "document.body.innerText.includes('Which color?')" 120
pick() { js "[...document.querySelectorAll('button,[role=radio],[role=button],label')].filter(b=>/^$1(\\s|$)/.test(b.innerText.trim())).at(-1)?.click();1" >/dev/null || true; sleep 1; }
pick Red; shot 6-question-after-start
until_js "document.body.innerText.includes('Which size?')"; pick Small; pick Submit
until_js "document.body.innerText.includes('Got the answer.')" 120; shot 7-answered
is "止まる前の質問に、起こした後で答えられる" "$(js "document.body.innerText.includes('Got the answer.')")" true
ab open "$O$(path_of approve)" >/dev/null; until_js "document.body.innerText.includes('Cancelled because')" 120; shot 8-approval-after-start
export_all
is "止まる前の承認は、起こすと取り消される" "$(jq -r --arg t "$(cat "$W/approve")" '.[]|select(.thread==$t).view.projection.runtimeRequests|map(.status)|join(" ")' "$W/copies.json")" expired
[ -z "$OUT" ] || cp "$LOG" "$OUT/relay.jsonl"

[ "$FAILED" = 0 ] && echo "全部通った" || echo "外れた確かめがある"
finish "$FAILED"
