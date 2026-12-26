#!/bin/sh
# git の credential helper（/etc/gitconfig の credential.https://github.com.helper）。
# repo の owner の目印を返す。owner のものが無ければ、全部の owner に使うもの（_any）を返す。
# 返すのは値でなく目印で、Worker が本物に替える（docs/03）。変わるので毎回ファイルから読む（置くのは github.mjs）
[ "${1:-}" = get ] || exit 0
DIR=/tmp/agent-cloud/github/tokens
path=""
while IFS= read -r line; do
  [ -z "$line" ] && break
  case "$line" in path=*) path=${line#path=} ;; esac
done
name=${path%%/*}
owner=$(printf '%s' "$name" | tr 'A-Z' 'a-z')
case "$owner" in *[!a-z0-9-]*) owner="" ;; esac
for f in "$DIR/${owner:-_any}" "$DIR/_any"; do
  if [ -s "$f" ]; then
    echo "username=x-access-token"
    echo "password=$(cat "$f")"
    exit 0
  fi
done
echo "action app: no GitHub token for ${name}. Add one on the action page with ${name} as the owner" >&2
