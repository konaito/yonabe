#!/bin/sh
# t3 のラッパー（/usr/local/bin/t3。本物の起動役は /usr/local/lib/node_modules/t3/bin/t3.mjs）。
# コンテナの中の AI（/opt/agent-cloud/agent-context.sh で見分ける）が、`t3 auth` で T3 Code のセッションの
# トークンを作るのを止める（docs/09）。トークンは既定の scope で出て、画面と同じ /ws を駆動できる。
# 本人が画面の端末で使う t3 と、Worker が exec で呼ぶ t3（lib/container.ts の issueBearer、issueMcpToken）は、
# 祖先が AI でないので通す。t3 の CLI は何度も呼ばれないので、auth 以外も含めて毎回見分ける（git のラッパーと違い、速さのための早道は要らない）。
# 回り道: 本物の起動役を直に呼ぶ、node で起こす、`~/.t3/userdata/secrets` の署名鍵を読んで自分で署名する（docs/09）
REAL=/usr/local/lib/node_modules/t3/bin/t3.mjs
. /opt/agent-cloud/agent-context.sh
agent_context
[ "$AGENT" = 1 ] || exec "$REAL" "$@"
node /opt/agent-cloud/hooks/guard.mjs t3 "$@" || exit 2
exec "$REAL" "$@"
