#!/bin/sh
# 作業用の小さい git repo を用意し、t3 serve を前面で動かす
set -eu
WORK="${AGENT_CLOUD_WORK:-/home/node/work/demo}"
if [ ! -d "$WORK/.git" ]; then
  mkdir -p "$WORK"
  git -C "$WORK" init -q -b main
  printf 'hello\n' > "$WORK/hello.txt"
  git -C "$WORK" add hello.txt
  git -C "$WORK" -c user.name=action -c user.email=action@example.invalid commit -q -m "init"
fi
# t3 は自分の cwd で gh auth token を呼ぶ。repo の中で立てず、gh-shim.sh が既定のトークンを返すようにする
cd "$HOME"
# 利用者のデータを T3 Code の利用統計に送らない（T3 Code の docs/user/telemetry.md）。DO_NOT_TRACK は子の Claude Code も読み、
# feature flag の取得まで止めるので、T3 Code だけが読む名前を使う。Worker の exec はイメージの ENV を継がないので、ここで渡す（docs/03）
export T3CODE_TELEMETRY_ENABLED=false
exec t3 serve --host 0.0.0.0 --port "${T3_PORT:-3780}" "$@"
