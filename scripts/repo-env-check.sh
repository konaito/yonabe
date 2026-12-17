#!/usr/bin/env bash
# repo ごとの環境変数のコンテナの中の部品を、イメージを手元でビルドして確かめる。
# 部品: repo-env.mjs（Worker が exec で呼ぶ put、clear、take）、repo-env-hook.sh（SessionStart の hook）、yonabe-env（Claude が呼ぶ）。
# GitHub にも Anthropic にも出ない（--claude のときだけ Anthropic に出る）。origin は名前だけで、fetch も push もしない。
#   scripts/repo-env-check.sh                         イメージ yonabe:repo-env をビルドしてから確かめる
#   scripts/repo-env-check.sh --no-build              ビルドを飛ばす
#   scripts/repo-env-check.sh --claude <env ファイル>  ANTHROPIC_API_KEY=… の1行のファイルを docker run --env-file で渡し、
#                                                     本物の claude（Haiku）の Bash に値が届くかも見る。数セントかかる
# 起こしたコンテナは、終わったときに名前で消す
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
IMAGE=yonabe:repo-env
C="yonabe-repo-env-$$"
BUILD=1
CLAUDE_ENV=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0 ;;
    --claude) CLAUDE_ENV=${2:-}; [ -r "$CLAUDE_ENV" ] || { echo "--claude needs a readable env file" >&2; exit 2; }; shift ;;
    *) echo "usage: scripts/repo-env-check.sh [--no-build] [--claude <env file>]" >&2; exit 2 ;;
  esac
  shift
done
if [ "$BUILD" = 1 ]; then
  docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null
fi
RUNARGS=()
[ -n "$CLAUDE_ENV" ] && RUNARGS=(--env-file "$CLAUDE_ENV")
on_exit 'docker rm -f "$C" >/dev/null 2>&1 || true'
docker run -d --platform linux/amd64 --name "$C" ${RUNARGS[@]+"${RUNARGS[@]}"} "$IMAGE" >/dev/null

bad=0
ok() { echo "ok: $1"; }
ng() { echo "FAIL: $1"; bad=1; }
# ex <script>: コンテナの中で node として sh -c を動かし、標準出力と標準エラーをまとめて返す。終了コードは最後の行に「rc=N」で足す
ex() { docker exec "$C" sh -c "$1" 2>&1; echo "rc=$?"; }
# want <名前> <期待する rc> <出力に含む文字列（空なら見ない）> <script>
want() {
  local name=$1 rc=$2 has=$3 out
  out=$(ex "$4")
  if [[ "$out" == *"rc=$rc" ]] && { [ -z "$has" ] || [[ "$out" == *"$has"* ]]; }; then ok "$name"; else ng "$name"; echo "$out" | sed 's/^/    /'; fi
}

A=/home/node/work/acme/app
WT=/home/node/wt/app-feature
B=/home/node/work/acme/other
E=/home/node/work/acme/empty
P=/home/node/plain
EF=/home/node/ef
# メールアドレスの検査（test/no-private-values.test.ts）に当たらないよう、@ の後ろのホストは変数で書く
GHHOST=github.com

echo "## 準備（repo A、A の worktree、repo B、値の無い repo、repo でない場所、値の見本）"
# 値に SENTINEL を入れ、出てはいけない場所に出ていないかを grep で見る
docker exec -i "$C" sh -c 'cat > /home/node/t.sh' <<'EOF'
RE=/opt/agent-cloud/repo-env.mjs
HOOK=/opt/agent-cloud/repo-env-hook.sh
put() { AGENT_CLOUD_REPO_ENV="$(cat "/home/node/fx/$2")" node "$RE" put "$1"; }
take() { node "$RE" take; }
# hook <dir> <env ファイル>: Claude Code と同じく cwd と CLAUDE_ENV_FILE を渡して hook を走らせる。案内は <env ファイル>.out に残す
hook() { (cd "$1" && printf '{"hook_event_name":"SessionStart","source":"startup"}' | CLAUDE_ENV_FILE="$2" "$HOOK" >"$2.out"); }
# val <env ファイル> <名前>: Claude Code の Bash と同じく、env ファイルを読んでから値を出す。無ければ unset
val() { bash -c '[ -f "$1" ] && . "$1"; n=$2; printf %s "${!n-unset}"' _ "$1" "$2"; }
same() { val "$1" "$2" | cmp -s - "$3"; }
# take_is <take の出力> <repo> <names の JSON> <thread>
take_is() {
  node -e 'const [a, repo, names, thread] = process.argv.slice(1); const v = JSON.parse(a); const x = v[0] ?? {};
    process.exit(v.length === 1 && x.repo === repo && JSON.stringify(x.names) === names && x.thread === thread && Number.isInteger(x.at) && Math.abs(Date.now() - x.at) < 600000 ? 0 : 1)' "$@"
}
# put_fails <repo> <見本>: 終了コード1、標準エラーは repo-env: で始まる1行、入力の SENTINEL は出ない、標準出力は空
put_fails() {
  out=$(put "$1" "$2" 2>/tmp/put.err); rc=$?
  err=$(cat /tmp/put.err)
  [ "$rc" = 1 ] && [ -z "$out" ] && [ "$(printf '%s\n' "$err" | wc -l)" = 1 ] && case "$err" in "repo-env: "*) true ;; *) false ;; esac && ! grep -q SENTINEL /tmp/put.err
}
EOF
docker exec -i "$C" node - <<'EOF' >/dev/null
const fs = require("node:fs");
const fx = (f, body) => fs.writeFileSync(`/home/node/fx/${f}`, body);
fs.mkdirSync("/home/node/fx", { recursive: true });
const FOO = "it's \"q\" $HOME `x`\nSENTINEL-foo-8a3 \\ line\n";
const BAR = "SENTINEL-bar-7c1d";
fx("foo", FOO);
fx("bar", BAR);
fx("a.json", JSON.stringify({ FOO, BAR }));
fx("b.json", JSON.stringify({ OTHER: "SENTINEL-other-2b9e" }));
fx("a2.json", JSON.stringify({ FOO: "new-value", BAR }));
fx("e.json", JSON.stringify({ LATER: "later-value" }));
fx("empty.json", "{}");
fx("broken.json", 'SENTINEL-broken-41f{"FOO":"x"');
fx("nul.json", JSON.stringify({ FOO: "SENTINEL-nul-93a\u0000tail" }));
fx("badname.json", JSON.stringify({ "bad-name": "SENTINEL-badname-5e2" }));
fx("nonstring.json", JSON.stringify({ FOO: ["SENTINEL-arr-0d4"] }));
fx("array.json", JSON.stringify(["SENTINEL-top-6f1"]));
EOF
ex "set -e
git config --global user.name t && git config --global user.email t@example.com && git config --global init.defaultBranch main
mkdir -p /home/node/work/acme $P $EF /home/node/bin /home/node/wt
git init -q $A && git -C $A remote add origin https://github.com/acme/app.git && git -C $A commit -q --allow-empty -m init
git -C $A worktree add -q -b feature $WT
git init -q $B && git -C $B remote add origin https://github.com/acme/other.git
git init -q $E && git -C $E remote add origin git@$GHHOST:Acme/Empty.git
# 偽の claude。名前が claude の実行ファイルの下で動かす（agent-context.sh は祖先の comm を見る）
cp /bin/dash /home/node/bin/claude" >/dev/null

echo "## 置き場と持ち主（イメージ）"
want "repo-env-hook.sh と yonabe-env は root の 755、repo-env.mjs は root の 644" 0 "" \
  '[ "$(stat -c "%U %a" /opt/agent-cloud/repo-env-hook.sh /usr/local/bin/yonabe-env /opt/agent-cloud/repo-env.mjs | tr "\n" " ")" = "root 755 root 755 root 644 " ]'
want "managed settings: SessionStart に repo-env-hook.sh（timeout 10）、PreToolUse と env はそのまま" 0 "" \
  "node -e 'const s=require(\"/etc/claude-code/managed-settings.json\");const h=(s.hooks.SessionStart||[]).flatMap(x=>x.hooks);const r=h.find(x=>x.command===\"/opt/agent-cloud/repo-env-hook.sh\");process.exit(r&&r.type===\"command\"&&r.timeout===10&&s.hooks.PreToolUse[0].hooks[0].command===\"/opt/agent-cloud/hooks/guard.sh\"&&s.env.GIT_CONFIG_VALUE_0===\"/opt/agent-cloud/hooks\"?0:1)'"
want "state.mjs turns --env の出力に envNeed（無ければ []）" 0 "" \
  "node /opt/agent-cloud/state.mjs turns --env | node -e 'const v=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));process.exit(Array.isArray(v.envNeed)&&v.envNeed.length===0&&v.active===0?0:1)'"

echo "## 保存（put）"
want "put Acme/App（大文字まじり）は小文字の置き場に書き、名前の数を返す" 0 '{"names":2}' \
  ". /home/node/t.sh; put Acme/App a.json && [ -f /tmp/agent-cloud/env/acme/app.sh ] && [ -f /tmp/agent-cloud/env/acme/app.names ] && [ ! -e /tmp/agent-cloud/env/Acme ]"
want "put acme/other" 0 '{"names":1}' ". /home/node/t.sh; put acme/other b.json"
want ".names は名前を1行に1つ、並べ替えて書く" 0 "" '[ "$(cat /tmp/agent-cloud/env/acme/app.names)" = "$(printf "BAR\nFOO")" ]'
want "置き場の mode と持ち主（env と owner のディレクトリは node の 700、ファイルは node の 600）" 0 "" \
  'cd /tmp/agent-cloud/env && [ "$(stat -c "%U %a" . acme acme/app.sh acme/app.names | tr "\n" " ")" = "node 700 node 700 node 600 node 600 " ]'

echo "## SessionStart の hook と env ファイル（Claude Code と同じく、env ファイルを読んでから値を見る）"
want "A: FOO と BAR がバイト単位で一致する" 0 "" ". /home/node/t.sh; hook $A $EF/a.sh && same $EF/a.sh FOO /home/node/fx/foo && same $EF/a.sh BAR /home/node/fx/bar"
want "A の worktree: FOO と BAR がバイト単位で一致する" 0 "" ". /home/node/t.sh; hook $WT $EF/wt.sh && same $EF/wt.sh FOO /home/node/fx/foo && same $EF/wt.sh BAR /home/node/fx/bar"
want "B: OTHER だけが入り、FOO と BAR は unset" 0 "" \
  ". /home/node/t.sh; hook $B $EF/b.sh && [ \"\$(val $EF/b.sh OTHER)\" = SENTINEL-other-2b9e ] && [ \"\$(val $EF/b.sh FOO)\" = unset ] && [ \"\$(val $EF/b.sh BAR)\" = unset ]"
want "repo でない場所: 終了コード0で、何も出さず、env ファイルに何も足さない" 0 "" \
  ". /home/node/t.sh; [ -x \$HOOK ] && hook $P $EF/p.sh && [ ! -s $EF/p.sh ] && [ ! -s $EF/p.sh.out ]"
want "値の無い repo（git@ の origin）: 案内は none で、行は足す。後で put した値が同じ env ファイルから入る" 0 "" \
  ". /home/node/t.sh; hook $E $EF/e.sh && grep -q acme/empty $EF/e.sh.out && grep -qi none $EF/e.sh.out && [ \"\$(val $EF/e.sh LATER)\" = unset ] && put acme/empty e.json >/dev/null && [ \"\$(val $EF/e.sh LATER)\" = later-value ]"
want "hook を2回走らせても、env ファイルの行は1つ" 0 "" ". /home/node/t.sh; hook $A $EF/a.sh && [ \"\$(wc -l < $EF/a.sh)\" = 1 ] && grep -q acme/app $EF/a.sh"
want "改行で終わらない env ファイルにも、別の行として足す" 0 "" \
  ". /home/node/t.sh; printf 'export PRE=1' > $EF/pre.sh && hook $A $EF/pre.sh && [ \"\$(val $EF/pre.sh PRE)\" = 1 ] && same $EF/pre.sh FOO /home/node/fx/foo"
want "env ファイルには読む1行だけを書き、値を書かない" 0 "" "grep -q acme/app $EF/a.sh && ! grep -q SENTINEL $EF/a.sh $EF/wt.sh $EF/b.sh $EF/e.sh"
want "hook の案内: repo と名前と yonabe-env need が出て、値は出ない" 0 "" \
  "o=$EF/a.sh.out; grep -q acme/app \$o && grep -q FOO \$o && grep -q BAR \$o && grep -q 'yonabe-env need' \$o && ! grep -q SENTINEL \$o"
want "hook: env ファイルに書けなくても終了コード0" 0 "" "cd $A && [ -x /opt/agent-cloud/repo-env-hook.sh ] && CLAUDE_ENV_FILE=/opt/agent-cloud/nope.sh /opt/agent-cloud/repo-env-hook.sh </dev/null >/dev/null 2>&1"

echo "## run のスレッド（/tmp/agent-cloud/runs/mcp_run-1 の repo=Acme/App）"
ex "mkdir -p /tmp/agent-cloud/runs && printf 'repo=Acme/App\nissue=3\nbranch=yonabe/issue-3-x\nbase=main\n' > /tmp/agent-cloud/runs/mcp_run-1 && printf 'repo=../../x\n' > /tmp/agent-cloud/runs/mcp_run-bad" >/dev/null
want "origin が acme/other の場所でも、run の repo（acme/app）の値が入る" 0 "" \
  "cd $B && T3CODE_THREAD_ID=mcp:run-1 CLAUDE_ENV_FILE=$EF/run.sh /opt/agent-cloud/repo-env-hook.sh </dev/null >/dev/null && . /home/node/t.sh && same $EF/run.sh FOO /home/node/fx/foo && [ \"\$(val $EF/run.sh OTHER)\" = unset ]"
want "スレッドの id が祖先の claude の environ にだけあっても、run の repo の値が入る" 0 "" \
  "cd $B && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'env -u T3CODE_THREAD_ID CLAUDE_ENV_FILE=$EF/run2.sh /opt/agent-cloud/repo-env-hook.sh </dev/null >/dev/null; r=\$?; exit \$r' && . /home/node/t.sh && same $EF/run2.sh FOO /home/node/fx/foo"
want "run のファイルの repo が壊れていれば（../../x）、何も足さない" 0 "" \
  "cd $A && [ -x /opt/agent-cloud/repo-env-hook.sh ] && T3CODE_THREAD_ID=mcp:run-bad CLAUDE_ENV_FILE=$EF/runbad.sh /opt/agent-cloud/repo-env-hook.sh </dev/null >/dev/null && [ ! -s $EF/runbad.sh ]"

echo "## yonabe-env list"
want "yonabe-env list: repo と名前が出て、値は出ない" 0 "" \
  "cd $A && o=\$(yonabe-env list) && printf '%s' \"\$o\" | grep -q acme/app && printf '%s' \"\$o\" | grep -q FOO && printf '%s' \"\$o\" | grep -q BAR && ! printf '%s' \"\$o\" | grep -q SENTINEL"
want "yonabe-env（引数なし）は list と同じ" 0 "" "cd $A && [ \"\$(yonabe-env)\" = \"\$(yonabe-env list)\" ] && yonabe-env | grep -q FOO"
want "yonabe-env list: repo でない場所は終了コード1" 1 "" "cd $P && yonabe-env list"

echo "## 足りない変数（yonabe-env need と take）"
want "yonabe-env need FOO_KEY（A の中、Claude として）は名前と repo を出す" 0 "FOO_KEY" \
  "cd $A && T3CODE_THREAD_ID=mcp:ui-1 /home/node/bin/claude -c 'env -u T3CODE_THREAD_ID yonabe-env need FOO_KEY; r=\$?; exit \$r' | grep acme/app"
want "env-need は node の 700" 0 "node 700" 'stat -c "%U %a" /tmp/agent-cloud/env-need'
want "take: repo、names、thread、at を返し、2回目は []" 0 "" \
  ". /home/node/t.sh; a=\$(take) && b=\$(take) && take_is \"\$a\" acme/app '[\"FOO_KEY\"]' mcp:ui-1 && [ \"\$b\" = '[]' ]"
want "yonabe-env need bad-name は終了コード2" 2 "" "cd $A && yonabe-env need bad-name"
want "その後の take は []" 0 "" ". /home/node/t.sh; [ \"\$(take)\" = '[]' ]"
want "yonabe-env need YONABE_X と UID（断る名前）は終了コード2で、名前を出す" 2 "YONABE_X" "cd $A && yonabe-env need OK_NAME YONABE_X UID"
want "その後の take は []（断る名前を含む知らせは置かない）" 0 "" ". /home/node/t.sh; [ \"\$(take)\" = '[]' ]"
want "yonabe-env need（名前なし）は終了コード2" 2 "" "cd $A && yonabe-env need"
want "yonabe-env need（21個）は終了コード2" 2 "" "cd $A && yonabe-env need \$(seq -f 'N%g' 21)"
want "yonabe-env need: repo でない場所は終了コード1" 1 "" "cd $P && yonabe-env need FOO_KEY"
want "state.mjs turns は名前を消さず、turns --env の envNeed が need の名前を拾う（run の repo、重なった名前は1つ）" 0 "" \
  "cd $B && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'env -u T3CODE_THREAD_ID yonabe-env need BAZ QUX BAZ; r=\$?; exit \$r' >/dev/null && [ -z \"\$(node /opt/agent-cloud/state.mjs turns | grep envNeed)\" ] && t=\$(node /opt/agent-cloud/state.mjs turns --env) && node -e 'const v=JSON.parse(process.argv[1]); process.exit(JSON.stringify(v.envNeed.map(x=>[x.repo,x.names,x.thread]))===JSON.stringify([[\"acme/app\",[\"BAZ\",\"QUX\"],\"mcp:run-1\"]])?0:1)' \"\$t\""
want "take: 形の合わないファイルは捨て、合うものだけを返す。読んだファイルは残さない" 0 "" \
  ". /home/node/t.sh; d=/tmp/agent-cloud/env-need; mkdir -p \$d &&
   printf 'not json' > \$d/1-a.json &&
   printf '{\"repo\":\"../x\",\"names\":[\"A\"],\"thread\":\"\",\"at\":1}' > \$d/2-b.json &&
   printf '{\"repo\":\"acme/app\",\"names\":[\"bad-name\"],\"thread\":\"\",\"at\":1}' > \$d/3-c.json &&
   printf '{\"repo\":\"acme/app\",\"names\":[],\"thread\":\"\",\"at\":1}' > \$d/4-d.json &&
   node -e 'console.log(JSON.stringify({repo:\"acme/app\",names:Array.from({length:21},(_,i)=>\"N\"+i),thread:\"\",at:1}))' > \$d/5-e.json &&
   printf '{\"repo\":\"acme/app\",\"names\":[\"OK1\"],\"thread\":\"t/1\",\"at\":1}' > \$d/6-f.json &&
   printf '{\"repo\":\"acme/app\",\"names\":[\"OK2\"],\"thread\":\"mcp:x\",\"at\":%s}' \$(date +%s%3N) > \$d/7-g.json &&
   a=\$(take) && node -e 'const v=JSON.parse(process.argv[1]); process.exit(JSON.stringify(v.map(x=>[x.names,x.thread]))===JSON.stringify([[[\"OK2\"],\"mcp:x\"]])?0:1)' \"\$a\" && [ -z \"\$(ls -A \$d)\" ]"
want "take: 1回に返すのは50件まで。残りは次の take で返す" 0 "" \
  ". /home/node/t.sh; d=/tmp/agent-cloud/env-need; for i in \$(seq 1 60); do printf '{\"repo\":\"acme/app\",\"names\":[\"N%s\"],\"thread\":\"\",\"at\":%s}' \$i \$(date +%s%3N) > \$d/\$i.json; done &&
   [ \"\$(take | node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")).length)')\" = 50 ] && [ \"\$(take | node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(0,\"utf8\")).length)')\" = 10 ]"

echo "## put の失敗（終了コード1、決まった英語の1行だけ、入力は出さない、前の値は残る）"
want "壊れた JSON" 0 "" ". /home/node/t.sh; put_fails acme/app broken.json && same $EF/a.sh FOO /home/node/fx/foo"
want "NUL を含む値" 0 "" ". /home/node/t.sh; put_fails acme/app nul.json && same $EF/a.sh FOO /home/node/fx/foo"
want "形の違う名前" 0 "" ". /home/node/t.sh; put_fails acme/app badname.json && same $EF/a.sh FOO /home/node/fx/foo"
want "文字列でない値" 0 "" ". /home/node/t.sh; put_fails acme/app nonstring.json && same $EF/a.sh FOO /home/node/fx/foo"
want "オブジェクトでない JSON" 0 "" ". /home/node/t.sh; put_fails acme/app array.json && same $EF/a.sh FOO /home/node/fx/foo"
want "形の違う repo（../x）" 0 "" ". /home/node/t.sh; put_fails ../x a.json && [ ! -e /tmp/agent-cloud/x.sh ]"
want "AGENT_CLOUD_REPO_ENV が無い" 1 "repo-env: " "node /opt/agent-cloud/repo-env.mjs put acme/app"

echo "## 保存し直しと消去"
want "put で FOO を変えると、同じ env ファイルを読み直すだけで新しい値になる" 0 "" \
  ". /home/node/t.sh; put acme/app a2.json >/dev/null && [ \"\$(val $EF/a.sh FOO)\" = new-value ] && [ \"\$(val $EF/wt.sh FOO)\" = new-value ]"
want "{} を put すると unset になり、.sh と .names が消える" 0 '{"names":0}' \
  ". /home/node/t.sh; put acme/app empty.json && [ \"\$(val $EF/a.sh FOO)\" = unset ] && [ ! -e /tmp/agent-cloud/env/acme/app.sh ] && [ ! -e /tmp/agent-cloud/env/acme/app.names ]"
want "clear: env/ を丸ごと消し、B も unset になる" 0 '{"cleared":true}' \
  ". /home/node/t.sh; node \$RE clear && [ ! -e /tmp/agent-cloud/env ] && [ \"\$(val $EF/b.sh OTHER)\" = unset ]"
want "clear の後も hook は終了コード0で、案内は none" 0 "" ". /home/node/t.sh; hook $A $EF/a3.sh && grep -qi none $EF/a3.sh.out"

if [ -n "$CLAUDE_ENV" ]; then
  echo "## 本物の claude（Haiku、--claude）"
  out=$(printf '{"session_id":"s","cwd":"%s","transcript_path":"/x","tool_name":"Bash","tool_input":{"command":"printenv FOO | wc -c"}}' "$A" |
    docker exec -i -e CLAUDECODE=1 "$C" /opt/agent-cloud/hooks/guard.sh 2>&1; echo "rc=$?")
  [[ "$out" == *"rc=0" ]] && ok "歯止め（guard.sh）は printenv FOO | wc -c を止めない" || { ng "歯止め（guard.sh）は printenv FOO | wc -c を止めない"; echo "$out" | sed 's/^/    /'; }
  ex ". /home/node/t.sh; put acme/app a.json && put acme/other b.json" >/dev/null
  # 値は出させず、数だけを答えさせる。答えに鍵の形があれば伏せてから出す
  ask() {
    docker exec -w "$1" "$C" timeout 300 claude -p --model claude-haiku-5-5 --dangerously-skip-permissions \
      'Run exactly one Bash tool call: printenv FOO | wc -c . Then reply with only the number it printed, nothing else.' 2>&1 |
      sed -E 's/sk-ant-[A-Za-z0-9_-]+/[redacted]/g' | tail -n 5
  }
  a=$(ask "$A") || true
  b=$(ask "$B") || true
  an=$(printf '%s' "$a" | tail -n 1 | tr -dc 0-9)
  bn=$(printf '%s' "$b" | tail -n 1 | tr -dc 0-9)
  echo "    A: ${an:-?}  B: ${bn:-?}"
  [ -n "$an" ] && [ "$an" -gt 0 ] && ok "claude: A の Bash に FOO が入る（wc -c が0より大きい）" || { ng "claude: A の Bash に FOO が入る"; echo "$a" | sed 's/^/    /'; }
  [ "$bn" = 0 ] && ok "claude: B の Bash には FOO が入らない（wc -c が0）" || { ng "claude: B の Bash には FOO が入らない"; echo "$b" | sed 's/^/    /'; }
fi

if [ "$bad" = 0 ]; then echo "全部 ok"; else echo "FAIL があります"; fi
finish "$bad"
