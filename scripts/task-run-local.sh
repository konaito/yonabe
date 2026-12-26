#!/usr/bin/env bash
# 決まった命令の run（docs/04 の「決まった命令の run」）を、手元の action と本物の GitHub の試験用 repo で通しで見る。
#
#   AC_URL=http://localhost:5291 scripts/task-run-local.sh <owner/repo>
#   AC_ENV_FILE=<ANTHROPIC_API_KEY を書いたファイル> AC_URL=… scripts/task-run-local.sh <owner/repo>    # claude が true の task も流す（課金される）
#
# 前もって vite を起こし（.claude/skills/verify-action の「手元」）、repo の既定のブランチに
# features/task-runs.md の .action/tasks.json と pydeps/ を置く。GitHub のトークンは `gh auth token`。AC_GH_TOKEN_FILE で替えられる。
# 入れた値（GitHub のトークン、API トークン、repo の環境変数、Claude の鍵）は、失敗しても終わりに消し、コンテナを止める。
# 値は引数とログに出さない。結果は ART（既定 artifacts/verify/task-runs-<日時>）に置く。1つでも外れたら終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
REPO="${1:?usage: scripts/task-run-local.sh <owner/repo>}"
URL="${AC_URL:-http://localhost:5291}"
case "$URL" in http://localhost:*|http://127.0.0.1:*) ;; *) echo "AC_URL は手元（http://localhost:<port>）にしてください: $URL" >&2; exit 2 ;; esac
ART="${ART:-artifacts/verify/task-runs-$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$ART"
VALUE_DIR="$(mktemp -d)"
chmod 700 "$VALUE_DIR"
export RUNS_URL="$URL" RUNS_TOKEN_FILE="$VALUE_DIR/runs-token" RUNS_SOURCE=task-run-local

# 本文は3つめの引数の JSON か、- のときは標準入力から渡す。値の入った本文は標準入力で渡し、引数とファイルに出さない
api() {
  if [ "${3:-}" = - ]; then curl -sS -X "$1" "$URL/action/api/$2" -H "origin: $URL" -H 'content-type: application/json' --data-binary @-
  else curl -sS -X "$1" "$URL/action/api/$2" -H "origin: $URL" -H 'content-type: application/json' ${3:+--data-binary "$3"}; fi
}
# 標準入力の値を、<欄> として JSON（2つめの引数）に足して出す
body_with() { python3 -c 'import json,sys; d=json.loads(sys.argv[2]); d[sys.argv[1]]=sys.stdin.read().strip(); print(json.dumps(d))' "$1" "$2"; }
GITHUB_PUT=""; KEYED=""; TOKEN_ID=""
cleanup() {
  [ -z "$TOKEN_ID" ] || api DELETE tokens "$(jq -nc --arg id "$TOKEN_ID" '{id:$id}')" >/dev/null 2>&1 || true
  api DELETE env "$(jq -nc --arg repo "$REPO" '{repo:$repo,name:"TASK_SECRET"}')" >/dev/null 2>&1 || true
  [ -z "$GITHUB_PUT" ] || api DELETE github/tokens '{"owner":null}' >/dev/null 2>&1 || true
  [ -z "$KEYED" ] || api DELETE claude >/dev/null 2>&1 || true
  api POST stop >/dev/null 2>&1 || true
  rm -rf "$VALUE_DIR"
}
on_exit cleanup
bad=0
check() { # <名前> <実際> <期待>
  if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1"; echo "    実際: ${2:0:300}"; echo "    期待: ${3:0:300}"; bad=1; fi
}
post() { # <task> → run の id
  scripts/runs.sh task "$REPO" "$1" > "$ART/post-$1.json"
  jq -r .run.id "$ART/post-$1.json"
}
wait_run() { # <id> <名前> → 終わった run の JSON
  scripts/runs.sh wait "$1" 600 2>"$ART/wait-$2.log" | tee "$ART/run-$2.json"
}
summary() { jq -c '.run|{state,exitCode,kind:.error.kind,code:.error.code,tail:.output.tail}'; }

echo "## 値を入れる"
status="$(api GET status)"
[ "$(jq -r .key <<<"$status")" = null ] || [ -z "${AC_ENV_FILE:-}" ] || { echo "Claude の鍵が保存されている。上書きしないので、先に消してください" >&2; exit 2; }
[ "$(jq -r '.github|length' <<<"$status")" = 0 ] || { echo "GitHub のトークンが保存されている。上書きしないので、先に消してください" >&2; exit 2; }
GITHUB_PUT=1
if [ -n "${AC_GH_TOKEN_FILE:-}" ]; then saved="$(body_with token '{}' < "$AC_GH_TOKEN_FILE" | api PUT github/tokens -)"; else saved="$(gh auth token | body_with token '{}' | api PUT github/tokens -)"; fi
check "GitHub のトークンを保存する" "$(jq -r .ok <<<"$saved")" true
if [ -n "${AC_ENV_FILE:-}" ]; then
  KEYED=1
  # shellcheck disable=SC1090
  saved="$( (set -a; . "$AC_ENV_FILE"; set +a; printf '%s' "$ANTHROPIC_API_KEY") | body_with value '{}' | api PUT claude -)"
  check "Claude の鍵を保存する" "$(jq -r .ok <<<"$saved")" true
fi
made="$(api POST tokens "$(jq -nc --arg repo "$REPO" '{name:"task-run-local",allow:[$repo],text:false}')")"
TOKEN_ID="$(jq -r .id <<<"$made")"
(umask 077; jq -r .value <<<"$made" > "$RUNS_TOKEN_FILE")
made=""
SECRET_FILE="$VALUE_DIR/task-secret"
(umask 077; printf 'MARKtask%s' "$(openssl rand -hex 10)" > "$SECRET_FILE")
put_secret() { body_with value "$(jq -nc --arg repo "$REPO" '{repo:$repo,name:"TASK_SECRET"}')" < "$SECRET_FILE" | api PUT env -; }
check "repo の環境変数を保存する" "$(put_secret | jq -r .ok)" true

echo "## 終了コードで終わる（ok、fail、secret、uv、deps）"
HEAD="$(gh api "repos/$REPO/commits/HEAD" --jq .sha)"
declare -a NAMES=(ok fail secret uv deps)
declare -a IDS=()
for t in "${NAMES[@]}"; do IDS+=("$(post "$t")"); done
check "受けた run に先頭の commit が入る" "$(jq -r .run.commit "$ART/post-ok.json")" "$HEAD"
for i in "${!NAMES[@]}"; do wait_run "${IDS[$i]}" "${NAMES[$i]}" > /dev/null; done
check "ok は done、終了コード0" "$(summary < "$ART/run-ok.json")" '{"state":"done","exitCode":0,"kind":null,"code":null,"tail":"ok from a task\n"}'
check "fail は failed、exit、終了コード3" "$(summary < "$ART/run-fail.json")" '{"state":"failed","exitCode":3,"kind":"exit","code":"task_exit","tail":"failing on purpose\n"}'
check "secret は値を伏せる" "$(summary < "$ART/run-secret.json")" '{"state":"done","exitCode":0,"kind":null,"code":null,"tail":"value=[redacted]\ndone\n"}'
check "uv はイメージの python3 で動く" "$(jq -r '.run.state + " " + (.run.output.tail[0:5])' "$ART/run-uv.json")" "done 3.13."
check "deps は PyPI から依存を取って動く" "$(jq -r '.run.state + " " + (.run.output.tail | test("\nhttpx [0-9.]+\n") | tostring)' "$ART/run-deps.json")" "done true"
jq -r .run.output.tail "$ART/run-deps.json" | grep -E "uv cache|took" | sed 's/^/    /'
check "値は API の出力と結果の置き場に無い" "$( (scripts/runs.sh list; scripts/runs.sh get "${IDS[2]}"; cat "$ART"/*) | grep -cF -f "$SECRET_FILE" || true)" 0
[ ! -d .void ] || check "値は手元の保存（.void）に無い" "$(grep -rlaF -f "$SECRET_FILE" .void | wc -l | tr -d ' ')" 0

echo "## 断り方"
code_of() { scripts/runs.sh raw POST /api/runs "$1" | sed -E 's/^([0-9]+) .*"code":"([a-z_]+)".*/\1 \2/'; }
check "無い task は 400 task_not_found" "$(code_of "$(jq -nc --arg r "$REPO" '{repo:$r,task:"nightly"}')")" "400 task_not_found"
check "task と issue を一緒に送ると 400 unknown_field" "$(code_of "$(jq -nc --arg r "$REPO" '{repo:$r,task:"ok",issue:1}')")" "400 unknown_field"

echo "## 時間切れ（slow、約1分）"
slow="$(post slow)"
sleep 5
check "動いている同じ task は 409 run_exists" "$(code_of "$(jq -nc --arg r "$REPO" '{repo:$r,task:"slow"}')")" "409 run_exists"
wait_run "$slow" slow > /dev/null
check "slow は timeout で止まる" "$(jq -c '.run|{state,kind:.error.kind,code:.error.code}' "$ART/run-slow.json")" '{"state":"failed","kind":"timeout","code":"task_timeout"}'

echo "## 中止"
c="$(post slow)"
for _ in $(seq 1 60); do [ "$(scripts/runs.sh get "$c" | jq -r .run.state)" = running ] && break; sleep 5; done
scripts/runs.sh cancel "$c" > "$ART/cancel.json"
wait_run "$c" cancel > /dev/null
check "動いている run を中止すると cancelled で終わる" "$(jq -r .run.state "$ART/run-cancel.json")" cancelled

echo "## 足りない環境変数（needs-env）"
api DELETE env "$(jq -nc --arg repo "$REPO" '{repo:$repo,name:"TASK_SECRET"}')" > /dev/null
needs="$(post secret)"
wait_run "$needs" needs-env > /dev/null
check "命令を走らせずに needs-env で終わる" "$(jq -c '.run|{state,kind:.error.kind,code:.error.code,output}' "$ART/run-needs-env.json")" '{"state":"failed","kind":"needs-env","code":"task_needs_env","output":null}'
check "画面の一覧に足りない名前が出る" "$(api GET env | jq -r --arg r "$REPO" '[.repos[]|select(.repo==$r)|.need[]?.name]|join(",")')" TASK_SECRET
before="$(scripts/runs.sh list | jq '.runs|length')"
check "保存し直しても続きの run は並ばない" "$(put_secret | jq -c '{ok,continued}')" '{"ok":true,"continued":0}'
sleep 70
check "70秒たっても run は増えない" "$(scripts/runs.sh list | jq '.runs|length')" "$before"

if [ -n "$KEYED" ]; then
  echo "## claude が true の task（Haiku、1ターン）"
  c="$(post claude)"
  wait_run "$c" claude > /dev/null
  check "claude -p が目印だけで通る" "$(jq -r '.run.state + " " + (.run.output.tail | ascii_downcase | test("ok") | tostring)' "$ART/run-claude.json")" "done true"
fi

echo
[ "$bad" = 0 ] && echo "PASS（結果は ${ART}）" || echo "FAIL（結果は ${ART}）"
finish "$bad"
