#!/usr/bin/env bash
# No project の会話から repo を選んで続ける仕組み（docs/08-project-link.md）のうち、コンテナの中の部品と、t3 の文書に無い口を確かめる。
# t3 の版（container/Dockerfile の T3_VERSION）を上げるときは、必ず流す。Claude も GitHub も呼ばないので、鍵は要らず、課金もされない。
#   scripts/project-link-check.sh             イメージ action:project-link をビルドしてから確かめる
#   scripts/project-link-check.sh --no-build  ビルドを飛ばす
# 起こしたコンテナは、終わったときに名前で消す。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
IMAGE=action:project-link
C="action-project-link-$$"
[ "${1:-}" = --no-build ] || docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null
on_exit 'docker rm -f "$C" >/dev/null 2>&1 || true'
docker run -d --platform linux/amd64 --name "$C" "$IMAGE" >/dev/null

bad=0
ok() { echo "ok: $1"; }
ng() { echo "FAIL: $1"; echo "${2:-}" | head -c 800 | sed 's/^/    /'; bad=1; }
ex() { docker exec -u node "$C" sh -c "$1" 2>&1; }
has() { # <名前> <含む文字列> <出力>
  if [[ "$3" == *"$2"* ]]; then ok "$1"; else ng "$1" "$3"; fi
}
is() { if [ "$2" = "$3" ]; then ok "$1"; else ng "$1" "実際: $2 / 期待: $3"; fi; }

echo "## hook と道具（祖先の claude は、名前だけ同じ偽物）"
S=/home/node/.t3/scratch/2026-12-16-check-0839fdd9
ex "mkdir -p $S /home/node/work/octo/app /home/node/bin /tmp/agent-cloud/runs; cp /bin/dash /home/node/bin/claude
printf 'repo=octo/app\nissue=3\nbranch=b\nbase=main\n' > /tmp/agent-cloud/runs/mcp_run-1
echo '{\"at\":1,\"incomplete\":false,\"repos\":[{\"name\":\"octo/app\",\"description\":\"demo\",\"pushedAt\":1,\"archived\":false}]}' > /tmp/agent-cloud/projects.json" >/dev/null
# as <cwd> <スレッドの id> <命令>: そのスレッドの claude の子として動かす
as() { docker exec -u node -w "$1" -e T3CODE_THREAD_ID="$2" "$C" /home/node/bin/claude -c "$3; true" 2>&1; }
HOOK='echo "{}" | /opt/agent-cloud/project-hook.sh'
has "No project の会話では、選び方と最近の repo を伝える" "octo/app | pushed" "$(as "$S" t-1 "$HOOK")"
is "repo の会話では何も出さない" "$(as /home/node/work/octo/app t-1 "$HOOK")" ""
is "scratch の親では何も出さない" "$(as /home/node/.t3/scratch t-1 "$HOOK")" ""
is "API の run では何も出さない" "$(as "$S" mcp:run-1 "$HOOK")" ""
is "managed settings が、会話の始めと発言のたびに hook を呼ぶ" "$(ex "node -e 'const h=JSON.parse(require(\"fs\").readFileSync(\"/etc/claude-code/managed-settings.json\",\"utf8\")).hooks;console.log([\"SessionStart\",\"UserPromptSubmit\"].map((k)=>JSON.stringify(h[k]).includes(\"project-hook.sh\")).join())'")" true,true
PROMPT='echo "{}" | /opt/agent-cloud/project-hook.sh prompt'
is "戻していなければ、発言のときに何も出さない" "$(as "$S" t-1 "$PROMPT")" ""
ex "echo '{\"sessions\":[],\"back\":{\"t-2\":[\"octo/app\"]}}' > /tmp/agent-cloud/project-links.json" >/dev/null
has "戻した会話では、発言のときに戻した repo を伝える" "the user undid your choice of octo/app" "$(as "$S" t-2 "$PROMPT")"
is "戻した repo があっても、ほかの会話では何も出さない" "$(as "$S" t-1 "$PROMPT")" ""
said_of() { docker exec -u node "$C" node --input-type=module -e "import { readSaid } from '/opt/agent-cloud/projects.mjs'; console.log(JSON.stringify(readSaid('$1')))" 2>&1; }
as "$S" t-3 "printf '%s' '{\"prompt\":\"app の README\"}' | /opt/agent-cloud/project-hook.sh prompt" >/dev/null
has "発言のときに、本人の文をスレッドごとに残す（#81）" '"typed":true,"text":"app の README"' "$(said_of t-3)"
is "repo の会話の発言は残さない" "$(as /home/node/work/octo/app t-4 "printf '%s' '{\"prompt\":\"app\"}' | /opt/agent-cloud/project-hook.sh prompt"; said_of t-4)" null
START='action-project start octo/app --reason why'
out=$(as "$S" t-5 "$START; echo exit=\$?")
has "名指しも find も無ければ始めず、find を求める（#81）" "no search has been run since that message" "$out"
has "名指しも find も無ければ、終了コード2" "exit=2" "$out"
as "$S" t-5 "action-project find demo" >/dev/null
has "find が説明で当てた repo は始める（#81）" "Done: octo/app is chosen" "$(as "$S" t-5 "$START")"
ex "node /opt/agent-cloud/projects.mjs take" >/dev/null
as "$S" t-1 "printf '%s' '{\"prompt\":\"octo/app の README\"}' | /opt/agent-cloud/project-hook.sh prompt" >/dev/null
has "No project の会話から、名指しした repo を頼める" "Done: octo/app is chosen" "$(as "$S" t-1 "$START")"
has "repo の会話からは頼めない" "start works only in" "$(as /home/node/work/octo/app t-1 "$START")"
has "API の run からは頼めない" "start works only in" "$(as "$S" mcp:run-1 "$START")"
has "claude の外からは頼めない" "start works only in" "$(docker exec -u node -w "$S" "$C" sh -c "$START; true" 2>&1)"
is "頼みは1件で、スレッドの id が入る" "$(ex "node /opt/agent-cloud/projects.mjs take | node -e 'const v=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));console.log(v.length,v[0].repo,v[0].thread)'")" "1 octo/app t-1"

echo "## 戻した repo は、本人の最後の発言に名前があるときだけ --again で始める（#82）"
said() { as "$S" t-2 "printf '%s' '{\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"$1\"}' | /opt/agent-cloud/project-hook.sh prompt"; }
AGAIN='action-project start octo/app --reason why --again; echo exit=$?'
said 'fix the demo' >/dev/null
out=$(as "$S" t-2 "$AGAIN")
has "名前の無い発言の後の --again は断る。終了コード2" "exit=2" "$out"
has "断るときは、名前が無いと返す" "does not name octo/app" "$out"
has "名前の無い発言では、戻した repo を選ばないよう伝える" "This message does not name octo/app" "$(said 'fix the demo')"
has "名前を挙げた発言では、--again で選べると伝える" "This message names octo/app" "$(said 'back to octo/app please')"
has "名前を挙げた発言の後の --again は通る" "Done: octo/app is chosen" "$(as "$S" t-2 "$AGAIN")"
said 'octo/app' >/dev/null
said 'something else' >/dev/null
has "名前を挙げた発言の後に名前の無い発言が来れば、断る" "exit=2" "$(as "$S" t-2 "$AGAIN")"
is "頼みは名前を挙げた後の1件だけ" "$(ex "node /opt/agent-cloud/projects.mjs take | node -e 'const v=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));console.log(v.length,v[0]?.repo,v[0]?.thread)'")" "1 octo/app t-2"
is "道具と hook は node から書き換えられない" "$(ex 'for f in /opt/agent-cloud/projects.mjs /opt/agent-cloud/project-hook.sh /usr/local/bin/action-project; do [ -w $f ] && echo $f; done; true')" ""

echo "## main 以外の台。t3 に渡した ACTION_ENTRANCE=0 を、claude が受け継いだ形（#71）"
unit() { docker exec -u node -w "$1" -e T3CODE_THREAD_ID="$2" -e ACTION_ENTRANCE=0 "$C" /home/node/bin/claude -c "$3; true" 2>&1; }
lacks() { if [[ "$3" == *"$2"* ]]; then ng "$1" "$3"; else ok "$1"; fi; }
out=$(unit "$S" t-1 "$HOOK")
has "台の No project の会話では、/action の Open へのリンクを出すよう伝える" "](/action)" "$out"
has "台の No project の会話では、頼んだ文をコードブロックで返すよう伝える" "code block" "$out"
lacks "台の No project の会話では、repo の選び方を伝えない" "action-project start" "$out"
out=$(unit "$S" t-2 "$PROMPT; echo end=\$?")
is "台では、戻した repo があっても発言のときに何も出さない" "$out" "end=0"
out=$(unit "$S" t-1 "$START; echo exit=\$?")
has "台からは頼めない。終了コード2で終える" "exit=2" "$out"
has "台から頼むと、/action の Open へのリンクを出すよう返す" "](/action)" "$out"
lacks "台から頼んでも、選んだとは返さない" "is chosen" "$out"
has "台では find も断る" "exit=2" "$(unit "$S" t-1 "action-project find app; echo exit=\$?")"
has "台では一覧も断る" "exit=2" "$(unit "$S" t-1 "action-project; echo exit=\$?")"
has "コマンドが自分の環境変数を消しても、祖先の claude の値で断る" "exit=2" "$(unit "$S" t-1 "env -u ACTION_ENTRANCE $START; echo exit=\$?")"
files=$(docker exec -u node "$C" ls -A /tmp/agent-cloud/project-start)
is "台からの頼みは、ファイルを置かない" "$files" ""

echo "## 設定のチャットの台。Worker が root で置く managed settings の drop-in に、設定の MCP の名前がある形（docs/11）"
MCP_FILE=/etc/claude-code/managed-settings.d/50-action-mcp.json
docker exec -u root "$C" sh -c "umask 022; mkdir -p ${MCP_FILE%/*} && echo '{\"managedMcpServers\":{\"action-settings\":{\"type\":\"http\",\"url\":\"https://mcp-gateway.internal/_action/settings\"}}}' > $MCP_FILE"
out=$(unit "$S" t-1 "$HOOK")
has "設定の台の No project の会話では、設定のチャットの文を伝える" "this is the settings chat" "$out"
has "設定の台では、鍵とトークンを受けないよう伝える" "never accept one" "$out"
has "設定の台では、設定を変えるのは本人の承認だけだと伝える" "Only the user can approve" "$out"
lacks "設定の台では、repo の選び方を伝えない" "action-project" "$out"
is "設定の台では、発言のときに何も出さない" "$(unit "$S" t-2 "$PROMPT; echo end=\$?")" "end=0"
has "設定の台からは repo を頼めない。終了コード2で終える" "exit=2" "$(unit "$S" t-1 "$START; echo exit=\$?")"
is "設定の台の印は、node から書き換えられない" "$(ex "for p in ${MCP_FILE%/*} $MCP_FILE; do [ -w \$p ] && echo \$p; done; grep -c action-settings $MCP_FILE")" "1"
docker exec -u root "$C" sh -c "umask 022; echo '{\"managedMcpServers\":{\"notes\":{\"type\":\"http\",\"url\":\"https://mcp-gateway.internal/notes\"}}}' > $MCP_FILE"
lacks "外部の MCP だけを置いた台では、設定のチャットの文を出さない" "settings chat" "$(unit "$S" t-1 "$HOOK")"
docker exec -u root "$C" rm -f "$MCP_FILE"

echo "## t3（$(ex 't3 --version' | tail -1)）の文書に無い口。/ws の thread.archive と、No project の会話の形"
docker exec -u root "$C" sh -c 'mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt'
docker exec -i -u node "$C" sh -c 'cat > /tmp/ws.mjs' <<'JS'
// node ws.mjs <threadId> <commandId>: lib/container.ts の archiveThread と同じ1件を送り、返事を出す
import { readFileSync } from "node:fs";
const [threadId, commandId] = process.argv.slice(2);
const ws = new WebSocket("ws://localhost:3780/ws?orchestrationProtocol=2", { headers: { authorization: `Bearer ${readFileSync("/tmp/owner", "utf8").trim()}` } });
setTimeout(() => (console.log("timeout"), process.exit(1)), 15_000);
ws.onopen = () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload: { type: "thread.archive", commandId, threadId }, headers: [] }));
ws.onmessage = (m) => /"_tag":"(Exit|Defect)"/.test(String(m.data)) && (console.log(String(m.data)), process.exit(0));
ws.onclose = (e) => (console.log("closed", e.code, e.reason), process.exit(1));
JS
docker exec -i -u node "$C" sh -c 'cat > /tmp/mcp.mjs' <<'JS'
// node mcp.mjs <道具> <JSON>: lib/container.ts の mcpTool と同じく、読むだけのトークンで t3 の MCP を呼ぶ
import { readFileSync } from "node:fs";
let session;
const post = async (body) => {
  const headers = { authorization: `Bearer ${readFileSync("/tmp/reader", "utf8").trim()}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(session ? { "mcp-session-id": session } : {}) };
  const r = await fetch("http://localhost:3780/mcp", { method: "POST", headers, body: JSON.stringify(body) });
  session = r.headers.get("mcp-session-id") ?? session;
  const t = await r.text();
  return JSON.parse(r.headers.get("content-type")?.includes("event-stream") ? t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop() : t);
};
await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } } });
const r = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: process.argv[2], arguments: JSON.parse(process.argv[3]) } });
console.log(JSON.stringify(r.result?.structuredContent ?? r));
JS
ex 'cd /home/node/work/octo/app && git init -q -b main && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
/opt/agent-cloud/start-t3.sh >/dev/null; i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && break; sleep 0.5; done
t3 auth session issue --token-only --ttl 1h --label check > /tmp/owner
t3 auth session issue --subject mcp-client --scope orchestration:read --ttl 1h --label check --token-only > /tmp/reader
t3 project add /home/node/work/octo/app >/dev/null' >/dev/null
T="$(ex 'echo hi | t3 thread start /home/node/work/octo/app - --title check --provider claudeAgent --model claude-haiku-5-5 --json | tail -1 | node -pe "JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")).threadId"')"
has "t3 thread start がスレッドの id を返す" "mcp:" "$T"
head_of() { ex "node /tmp/mcp.mjs t3_thread_read '{\"threadId\":\"$T\",\"limit\":1,\"runLimit\":1}' | node -e 'const t=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")).thread;console.log(String(t[process.argv[1]]))' $1"; }
for _ in $(seq 60); do case "$(head_of status)" in running|queued|starting|preparing|waiting) sleep 1 ;; *) break ;; esac; done
is "アーカイブの前は archived が false" "$(head_of archived)" false
has "/ws に thread.archive を送ると Success が返る" '"_tag":"Success"' "$(ex "node /tmp/ws.mjs '$T' action:check:1")"
is "アーカイブの後は archived が true" "$(head_of archived)" true
has "もう一度送ると「is already archived」で断る（lib/links.ts の archiveFailure が読む文）" "is already archived" "$(ex "node /tmp/ws.mjs '$T' action:check:2")"
is "アーカイブしたスレッドは一覧に出ない" "$(ex "node /tmp/mcp.mjs t3_thread_list '{\"allProjects\":true,\"limit\":100}' | grep -cF '$T' || true")" 0
has "スレッドの link の道は /threads/<環境>/<スレッド>" "/threads/" "$(head_of link)"
has "無いスレッドを読むと thread_not_found で断る（lib/links.ts の saysNoThread が読む code）" '\"code\":\"thread_not_found\"' "$(ex "node /tmp/mcp.mjs t3_thread_read '{\"threadId\":\"mcp:none\",\"limit\":1,\"runLimit\":1}'")"

[ "$bad" = 0 ] && echo "PASS" || { echo "FAIL"; exit 1; }
finish
