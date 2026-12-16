#!/usr/bin/env bash
# Cloudflare Access の One-time PIN を自分の Gmail から gog（Google の CLI）で読み、標準出力に出す。
# 見るのは <epoch 秒> より後に届いた、このアプリのログインコードのメールだけ
set -euo pipefail
SINCE="${1:?epoch 秒}"; HOST="${AC_HOST:?ログインする画面のホスト名}"
for _ in $(seq 15); do
  # 同じ件名のメールは1本のスレッドにまとまる。スレッドでなくメッセージで引き、届いた時刻が一番新しいものを読む
  id=$(gog gmail messages search "from:noreply@notify.cloudflare.com subject:\"login code for $HOST\" after:$SINCE" --max 5 --json 2>/dev/null | jq -r '[.messages[]?]|sort_by(.internalDateIso // .date)|last|.id // empty')
  if [ -n "$id" ]; then
    code=$(gog gmail get "$id" --json 2>/dev/null | jq -r '.. | strings' | grep -oE '(^|[^0-9A-Za-z#])[0-9]{6}([^0-9A-Za-z]|$)' | grep -oE '[0-9]{6}' | head -1 || true)
    [ -n "$code" ] && { printf %s "$code"; exit 0; }
  fi
  sleep 2
done
exit 1
