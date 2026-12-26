#!/usr/bin/env bash
# repo が宣言した決まった命令を走らせる台本（container/task.mjs、#92）を、組んだイメージの中で確かめる。
# Worker と同じく、本番の capability の形（scripts/prod-shape.sh）のコンテナで、capability を外した node の exec から流す。
# python3 と uv が node で動くこと、uv が Python を取りに行かない設定（/etc/uv/uv.toml）が効いていることも見る。
# repo はコンテナの中で作り、GitHub にも Anthropic にも出ない。uv の Python の取得を断る確かめは、断られなければ GitHub に出る。
#   scripts/task-run-check.sh <イメージ>
# 起こしたコンテナは、終わったときに名前で消す
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
. scripts/prod-shape.sh
IMAGE=${1:-}
[ -n "$IMAGE" ] || { echo "usage: scripts/task-run-check.sh <image>" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq が要る" >&2; exit 2; }
C="action-task-run-$$"
on_exit 'docker rm -f "$C" >/dev/null 2>&1 || true'
docker run -d --platform linux/amd64 "${PROD_RUN[@]}" --name "$C" "$IMAGE" >/dev/null

bad=0
ok() { echo "ok: $1"; }
ng() { echo "FAIL: $1"; bad=1; }
# check <名前> <得た値> <期待する値>
check() { if [ "$2" = "$3" ]; then ok "$1"; else ng "$1"; printf '    得た値: %s\n    期待: %s\n' "$2" "$3"; fi; }
T=/opt/agent-cloud/task.mjs
A=/home/node/work/acme/app
TASKS=/tmp/agent-cloud/tasks
# task <命令> <run> [ACTION_TASK]: lib/container.ts の run() と同じ前置き（capability を全部外す）を付けた node の exec で流す
task() {
  if [ $# -gt 2 ]; then worker_exec none -e "ACTION_TASK=$3" "$C" node "$T" "$1" "$2"; else worker_exec none "$C" node "$T" "$1" "$2"; fi
}
# spec <argv の JSON> <env の JSON> <timeoutSec>
spec() { jq -nc --arg repo "$A" --arg commit "$COMMIT" --argjson argv "$1" --argjson env "$2" --argjson t "$3" '{repo: $repo, commit: $commit, cwd: ".", argv: $argv, timeoutSec: $t, env: $env}'; }
# done_of <run>: 終わるまで待って read の JSON を出す。60秒で諦める
done_of() {
  local i=0 r
  while :; do
    r=$(task read "$1") || return 1
    [ "$(jq -r .state <<<"$r")" = done ] && { printf '%s\n' "$r"; return 0; }
    i=$((i + 1))
    [ $i -lt 300 ] || return 1
    sleep 0.2
  done
}
# inside <sh の台本> [引数...]: コンテナの中で node として流し、標準出力と標準エラーをまとめて返す
inside() { local s=$1; shift; docker exec "$C" sh -c "$s" sh "$@" 2>&1; }

echo "## 準備（コンテナの中に repo を作る。依存の無い uv の project）"
prep=$(inside "set -e
mkdir -p $A && cd $A && git init -q
cat > pyproject.toml <<'EOF'
[project]
name = \"app\"
version = \"0\"
requires-python = \">=3.12\"
dependencies = []
EOF
printf 'import sys\nprint(\"base_prefix=\" + sys.base_prefix)\nprint(\"version=%%d.%%d\" %% sys.version_info[:2])\n' > main.py
uv lock -q
git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m init") || { echo "repo を作れなかった（uv の無いイメージなど）: $prep" >&2; exit 1; }
COMMIT=$(inside "git -C $A rev-parse HEAD")
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "repo を作れなかった: $COMMIT" >&2; exit 1; }

echo "## python3 と uv（node の、capability を外した exec）"
v=$(worker_exec none "$C" python3 --version 2>&1)
[[ "$v" == "Python 3."* ]] && ok "python3 --version: $v" || ng "python3 --version: $v"
v=$(worker_exec none "$C" uv --version 2>&1)
[[ "$v" == "uv "* ]] && ok "uv --version: $v" || ng "uv --version: $v"
v=$(inside 'cat /etc/uv/uv.toml; stat -c "%U %a" /etc/uv/uv.toml /usr/local/bin/uv /usr/local/bin/uvx | tr "\n" " "')
check "/etc/uv/uv.toml は python-downloads = never、uv と設定は root の持ち物" "$v" 'python-downloads = "never"
root 644 root 755 root 755 '

echo "## 終了コード0、命令の環境変数と capability"
S="action-task-secret-$$-$RANDOM$RANDOM"
o=$(task start r_check1 "$(spec '["sh","-c","echo hello; tr \"\\0\" \"\\n\" < /proc/$$/environ | sort; grep -E \"^(CapEff|NoNewPrivs)\" /proc/self/status; echo \"secret=$SECRET\""]' "{\"SECRET\":\"$S\"}" 60)")
check "start は started:true" "$o" '{"started":true}'
r=$(done_of r_check1)
check "終了コード0" "$(jq -c '[.state, .exitCode, .timedOut, .spawnError]' <<<"$r")" '["done",0,false,null]'
check "命令に渡る環境変数は HOME、PATH、SECRET だけ（sh が起動したときの /proc/\$\$/environ）" "$(jq -r .tail <<<"$r" | grep -E '^[A-Z_]+=' | grep -vE '^(CapEff|NoNewPrivs)' | cut -d= -f1 | tr '\n' ' ')" "HOME PATH SECRET "
check "命令は capability を持たず、no-new-privs" "$(jq -r .tail <<<"$r" | grep -E '^(CapEff|NoNewPrivs)' | tr -s '\t ' ' ' | tr '\n' ' ')" "CapEff: 0000000000000000 NoNewPrivs: 1 "
check "値は tail で伏せる" "$(jq -r .tail <<<"$r" | grep '^secret=')" "secret=[redacted]"
v=$(inside 'grep -rlF --exclude-dir=work "$1" "$2" || echo none' "$S" "$TASKS")
check "値は置き場のファイルに残らない" "$v" none

echo "## 0以外の終了コード"
task start r_check2 "$(spec '["sh","-c","echo bye; exit 3"]' '{}' 60)" >/dev/null
r=$(done_of r_check2)
check "終了コード3" "$(jq -c '[.state, .exitCode, .tail]' <<<"$r")" '["done",3,"bye\n"]'

echo "## start は命令を待たずに戻り、clean は動いている組を止めて消す"
t0=$(date +%s)
task start r_check3 "$(spec '["sh","-c","echo up; sleep 303"]' '{}' 600)" >/dev/null
t1=$(date +%s)
[ $((t1 - t0)) -le 10 ] && ok "start が $((t1 - t0)) 秒で戻った" || ng "start が $((t1 - t0)) 秒かかった"
v=$(inside 'i=0; until pgrep -f "sleep 30[3]" >/dev/null; do i=$((i+1)); [ $i -lt 100 ] || { echo none; exit; }; sleep 0.1; done; echo alive')
check "命令が動いている" "$v" alive
r=$(task read r_check3)
check "走っている間の read は running" "$(jq -r .state <<<"$r")" running
task clean r_check3 >/dev/null
v=$(inside 'pgrep -f "sleep 30[3]" || echo none')
check "clean の後に命令の組が残らない" "$v" none
v=$(inside '[ -e "$1" ] && echo left || echo gone' "$TASKS/r_check3")
check "clean で置き場が消える" "$v" gone

echo "## 時間切れ（TERM を無視する組を、3秒後に KILL）"
task start r_check4 "$(spec '["sh","-c","trap \"\" TERM; (trap \"\" TERM; sleep 301) & echo up; sleep 302"]' '{}' 3)" >/dev/null
v=$(inside 'i=0; until pgrep -f "sleep 30[1]" >/dev/null; do i=$((i+1)); [ $i -lt 100 ] || { echo none; exit; }; sleep 0.1; done; echo alive')
check "時間切れの前は、孫が動いている" "$v" alive
r=$(done_of r_check4)
check "timedOut、SIGKILL、終了コード137" "$(jq -c '[.timedOut, .signal, .exitCode]' <<<"$r")" '[true,"SIGKILL",137]'
v=$(inside 'pgrep -f "sleep 30[12]" || echo none')
check "時間切れの後に組が残らない" "$v" none

echo "## clean で worktree が消える"
v=$(inside 'git -C "$1" worktree list | wc -l' "$A")
check "終わった run の worktree が残っている（r_check1、2、4 と本体）" "$v" 4
for run in r_check1 r_check2 r_check4; do task clean "$run" >/dev/null; done
v=$(inside 'git -C "$1" worktree list | wc -l' "$A")
check "clean の後は本体だけ" "$v" 1
v=$(inside 'ls -A "$1" | wc -l' "$TASKS")
check "置き場の下に何も残らない" "$v" 0

echo "## uv が手元の python3 を使い、取りに行かない"
task start r_check5 "$(spec '["uv","run","--frozen","main.py"]' '{}' 300)" >/dev/null
r=$(done_of r_check5)
check "task から uv run --frozen が手元の python3 で動く" "$(jq -c '[.exitCode, (.tail | split("\n") | map(select(startswith("base_prefix=") or startswith("version="))))]' <<<"$r")" '[0,["base_prefix=/usr","version=3.13"]]'
task start r_check6 "$(spec '["uv","run","--no-project","--python","3.12","python","-c","print(\"downloaded\")"]' '{}' 300)" >/dev/null
r=$(done_of r_check6)
code=$(jq -r .exitCode <<<"$r")
[ "$code" != 0 ] && [ "$code" != null ] && ok "イメージに無い 3.12 を頼むと、取りに行かずに失敗する（終了コード ${code}）" || { ng "イメージに無い 3.12 を頼んで失敗しなかった"; jq -r .tail <<<"$r" | tail -5 | sed 's/^/    /'; }
v=$(inside '[ -e /home/node/.local/share/uv/python ] && echo downloaded || echo none')
check "uv の Python の置き場ができていない" "$v" none
for run in r_check5 r_check6; do task clean "$run" >/dev/null; done
v=$(inside 'pgrep -f "task.mjs supervis[e]" || echo none')
check "監督が残っていない" "$v" none

if [ "$bad" = 0 ]; then echo PASS; else echo FAIL; fi
finish "$bad"
