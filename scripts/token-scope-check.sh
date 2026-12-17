#!/usr/bin/env bash
# API トークンの範囲を手元の vite で確かめる。DEV_NO_AUTH の手元だけで使う。本番には向けない
#
#   RUNS_URL=http://localhost:5291 scripts/token-scope-check.sh
#
# 許す repo を acme/allowed、文を受けない、で API トークンを作り、範囲の外の要求が 403、範囲の中が 403 以外になることを見る。
# 手元に GitHub のトークンが無いので、範囲の中の要求は 422 で止まる。終わったらトークンを消す。期待と違えば終了コード1
set -uo pipefail
U="${RUNS_URL:?RUNS_URL に手元の vite の URL を渡す}"
case "$U" in http://localhost:*|http://127.0.0.1:*) ;; *) echo "FAIL: 手元の URL だけを受ける: $U" >&2; exit 2 ;; esac
. "$(dirname "$0")/on-exit.sh"
D=$(mktemp -d); on_exit 'rm -rf "$D"'
web() { curl -s -H "origin: $U" -H 'content-type: application/json' "$@"; }
web -X POST "$U/yonabe/api/tokens" -d '{"name":"scope-check","repo":"acme/allowed","allow":["acme/allowed"],"text":false}' > "$D/t.json"
jq -r .value "$D/t.json" > "$D/tok" && id=$(jq -r .id "$D/t.json")
[ -s "$D/tok" ] && [ "$id" != null ] || { echo "FAIL: トークンを作れない: $(cat "$D/t.json")" >&2; exit 1; }
bad=0
check() {
  local name=$1 want=$2 method=$3 path=$4 body=$5 code
  code=$(curl -s -o "$D/b" -w '%{http_code}' -X "$method" "$U$path" -H "authorization: Bearer $(cat "$D/tok")" -H 'content-type: application/json' -d "$body")
  local ok=NG; if [ "$want" = 403 ]; then [ "$code" = 403 ] && ok=OK; else [ "$code" != 403 ] && ok=OK; fi
  [ $ok = OK ] || bad=1
  printf '%s %-30s want=%s got=%s %s\n' "$ok" "$name" "$want" "$code" "$(head -c 100 "$D/b")"
}
check "範囲の外の repo" 403 POST /api/runs '{"repo":"other/x","issue":1}'
check "範囲の外の repo（url）" 403 POST /api/runs '{"url":"https://github.com/other/x/issues/1"}'
check "範囲の外の repo の PR" 403 POST /api/runs '{"repo":"other/x","pr":2}'
check "範囲の中の PR に text" 403 POST /api/runs '{"repo":"acme/allowed","pr":2,"text":"hi"}'
check "messages に text" 403 POST /api/runs/r_zzzzzz/messages '{"text":"hi"}'
check "範囲の中の repo" not403 POST /api/runs '{"repo":"acme/allowed","issue":1}'
check "大文字の違い" not403 POST /api/runs '{"repo":"ACME/Allowed","issue":1}'
check "既定の repo" not403 POST /api/runs '{"issue":1}'
code=$(web -o /dev/null -w '%{http_code}' -X PATCH "$U/yonabe/api/tokens" -d "{\"id\":\"$id\",\"allow\":\"other/*\"}")
[ "$code" = 400 ] && echo "OK 既定の repo を外す範囲の変更は 400" || { echo "NG 既定の repo を外す範囲の変更が $code"; bad=1; }
web -X DELETE "$U/yonabe/api/tokens" -d "{\"id\":\"$id\"}" > /dev/null
finish "$bad"
