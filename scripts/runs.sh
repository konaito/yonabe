#!/usr/bin/env bash
# POST /api/runs を外から叩く台本。本番でも手元（vite）でも同じ命令で使う。ブラウザは使わない。
#
#   ./scripts/runs.sh <命令>
#
#   post <owner/repo> <issue> [Idempotency-Key]   run を並べる。本文は RUNS_MODEL（既定 claude-haiku-5-5、空にすると省く）と RUNS_SOURCE を足す
#   task <owner/repo> <task> [Idempotency-Key]    .action/tasks.json の決まった命令の run を並べる。本文は RUNS_SOURCE を足す
#   get <run の id>        1件
#   list [クエリ]          一覧（例: 'state=failed&source=ci'）
#   cancel <run の id>     途中で止める
#   wait <run の id> [秒]  done、failed、cancelled のどれかになるまで待ち、最後の run を出す（既定 900 秒）
#   raw <METHOD> <道> [本文]  そのまま送り、「HTTP の番号 本文」を出す。断られ方を見るときに使う
#
# 開く先は action.config.json から決まる。手元を見るときだけ RUNS_URL で上書きする（例 http://localhost:5291）
# 値はファイルから読み、引数と出力に出さない
#   RUNS_TOKEN_FILE    API トークン（yon_…）を1行で書いたファイル。画面の「API トークン」で作る
#   RUNS_ACCESS_FILE   本番だけ。Access のサービストークンを {"client_id":…,"client_secret":…} で書いたファイル
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/on-exit.sh"
if [ -z "${RUNS_URL:-}" ]; then . "$HERE/config.sh"; RUNS_URL="https://$ACTION_HOST"; fi
die() { echo "FAIL: $*" >&2; exit 1; }
[ -f "${RUNS_TOKEN_FILE:-}" ] || die "RUNS_TOKEN_FILE に API トークンのファイルを渡す"

# 値はヘッダのファイルに書いて curl -H @file で渡す。ps に出さない
HDR=$(mktemp); on_exit 'rm -f "$HDR"'; chmod 600 "$HDR"
printf 'authorization: Bearer %s\ncontent-type: application/json\n' "$(tr -d '\n' < "$RUNS_TOKEN_FILE")" > "$HDR"
if [ -n "${RUNS_ACCESS_FILE:-}" ]; then
  jq -r '"cf-access-client-id: \(.client_id)\ncf-access-client-secret: \(.client_secret)"' "$RUNS_ACCESS_FILE" >> "$HDR"
fi
req() { curl -s -H @"$HDR" -w '\n%{http_code}' "$@"; }
# 本文と番号を分け、番号が期待どおりでなければ止める
call() { local want=$1; shift; local out code; out=$(req "$@"); code=${out##*$'\n'}; out=${out%$'\n'*}; [[ " $want " == *" $code "* ]] || die "HTTP $code $out"; printf '%s\n' "$out"; }

case "${1:-}" in
  post)
    [ $# -ge 3 ] || die "post <owner/repo> <issue> [Idempotency-Key]"
    body=$(python3 -c 'import json,sys,os; b={"repo":sys.argv[1],"issue":int(sys.argv[2])}; m=os.environ.get("RUNS_MODEL","claude-haiku-5-5"); b.update({"model":m} if m else {}); s=os.environ.get("RUNS_SOURCE"); b.update({"source":s} if s else {}); print(json.dumps(b))' "$2" "$3")
    call "200 202" -X POST "$RUNS_URL/api/runs" ${4:+-H "idempotency-key: $4"} -d "$body" ;;
  task)
    [ $# -ge 3 ] || die "task <owner/repo> <task> [Idempotency-Key]"
    body=$(jq -cn --arg repo "$2" --arg task "$3" --arg source "${RUNS_SOURCE:-}" '{repo:$repo,task:$task} + (if $source == "" then {} else {source:$source} end)')
    call "200 202" -X POST "$RUNS_URL/api/runs" ${4:+-H "idempotency-key: $4"} -d "$body" ;;
  get) call 200 "$RUNS_URL/api/runs/$2" ;;
  list) call 200 "$RUNS_URL/api/runs${2:+?$2}" ;;
  cancel) call 200 -X POST "$RUNS_URL/api/runs/$2/cancel" ;;
  wait)
    end=$(( $(date +%s) + ${3:-900} ))
    while :; do
      r=$(call 200 "$RUNS_URL/api/runs/$2")
      s=$(printf '%s' "$r" | jq -r .run.state)
      echo "$(date +%T) $s $(printf '%s' "$r" | jq -c '{turns:.run.turns,pr:.run.prUrl,exitCode:.run.exitCode,error:.run.error.kind}')" >&2
      case "$s" in done|failed|cancelled) printf '%s\n' "$r"; finish ;; esac
      [ "$(date +%s)" -lt "$end" ] || die "待ちきれなかった（${s}）"
      sleep 15
    done ;;
  raw) out=$(req -X "$2" "$RUNS_URL$3" ${4:+-d "$4"}); echo "${out##*$'\n'} ${out%$'\n'*}" ;;
  *) sed -n '2,19p' "$0"; exit 2 ;;
esac
finish
