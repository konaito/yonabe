#!/bin/sh
# 作業用の小さい git repo を用意し、t3 serve を前面で動かす
set -eu
WORK="${AGENT_CLOUD_WORK:-/home/node/work/demo}"
if [ ! -d "$WORK/.git" ]; then
  mkdir -p "$WORK"
  git -C "$WORK" init -q -b main
  printf 'hello\n' > "$WORK/hello.txt"
  git -C "$WORK" add hello.txt
  git -C "$WORK" -c user.name=yonabe -c user.email=yonabe@example.invalid commit -q -m "init"
fi
# t3 は自分の cwd で gh auth token を呼ぶ。repo の中で立てず、gh-shim.sh が既定のトークンを返すようにする
cd "$HOME"
exec t3 serve --host 0.0.0.0 --port "${T3_PORT:-3780}" "$@"
