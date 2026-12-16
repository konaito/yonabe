#!/usr/bin/env bash
# 標準入力の値が、手元のコンテナのどこかにあるかを root で探し、見つかった場所の名前だけを出す。無ければ何も出さない。
#
#   printf '%s\n' "$VALUE" | scripts/container-scan.sh <コンテナの名前>
#
# 見る場所は、/ の下の全部のファイル（/proc、/sys、/dev を除く）と、全部のプロセスの環境変数と引数。値はコマンド行に出さない
set -euo pipefail
C="${1:?コンテナの名前を渡す}"
SCAN='set -u
IFS= read -r v
[ -n "$v" ] || { echo "EMPTY VALUE"; exit 0; }
for p in /proc/[0-9]*; do
  [ "$p" = "/proc/$$" ] && continue
  for f in environ cmdline; do
    if tr "\0" "\n" < "$p/$f" 2>/dev/null | grep -qF -- "$v"; then
      echo "$p/$f ($(tr "\0" " " < "$p/cmdline" 2>/dev/null | cut -c1-80))"
    fi
  done
done
grep -rlsF --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -- "$v" / 2>/dev/null || true'
docker exec -i -u 0 "$C" sh -c "$SCAN" | grep -v '^$' || true
