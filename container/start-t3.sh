#!/bin/sh
# t3 serve を、exec の接続から切り離して立てる。Claude の認証は、呼ぶ側が環境変数 ANTHROPIC_API_KEY か
# CLAUDE_CODE_OAUTH_TOKEN のどちらか1つで渡す。中身は値でなく目印で、Worker が本物に替える（docs/03）。
# どちらも無いときは、利用者がコンテナの中の Claude Code に元からある方法でログインする
set -eu
export HOME=/home/node
# GitHub と Anthropic への HTTPS は Worker が受けて認証を付ける（docs/03）。その証明書の CA を node でも信じる。
# git、gh、curl は OS の置き場を読む（Worker が root で update-ca-certificates を済ませてから呼ぶ）
export NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt
# git と gh が認証を聞き返して止まらないようにする。トークンが無ければすぐ失敗させる（docs/03）
export GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1
# git の hook は /opt/agent-cloud/hooks に固定する（歯止め）。環境変数の設定は repo の core.hooksPath（husky の .husky/_ など）より強い。
# repo 自身の hook は /opt/agent-cloud/hooks/_chain が呼び継ぐ。t3 が起こす claude には managed settings の env でも同じ値を渡す
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/opt/agent-cloud/hooks
. /etc/profile.d/action-npm-global.sh
RUN_DIR=/tmp/agent-cloud
mkdir -p "$RUN_DIR"
if [ -s "$RUN_DIR/t3.pid" ] && kill -0 "$(cat "$RUN_DIR/t3.pid")" 2>/dev/null; then
  echo "already running"
  exit 0
fi
cd "$HOME"
# Cloudflare は、node で動かす exec にも CAP_SYS_ADMIN や CAP_DAC_OVERRIDE などの capability を持たせる。t3 とその子（会話と端末の
# 全部）からは外す。持ったままだと、Codex のサンドボックス（bubblewrap）が起動せず、root の持ち物の歯止めも書き換えられる（docs/03、docs/09）。
# bounding は空にしない。no-new-privs があれば、setuid と file capability のどちらでも戻らず、capability の無い手元の Docker でも同じに動く
#
# setsid の子が自分の pid を書いてから entrypoint に置き換わる。stdin、stdout、stderr を exec から切り離す
setpriv --inh-caps=-all --ambient-caps=-all --no-new-privs setsid -f sh -c 'echo $$ > /tmp/agent-cloud/t3.pid; exec /usr/local/bin/agent-cloud-entrypoint' </dev/null >"$RUN_DIR/t3.log" 2>&1
echo started
