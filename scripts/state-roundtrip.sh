#!/usr/bin/env bash
# コンテナの中の保存と復元（container/state.mjs）を、空のコンテナ2つで確かめる。Cloudflare にも Anthropic にも触らない。
# Worker の exec に当たるもの（t3 の起動と停止、保存、復元）は、本番と同じ capability の形で、Worker と同じ前置きを付けて動かす（scripts/prod-shape.sh）
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/prod-shape.sh
. scripts/on-exit.sh
IMAGE="${1:-agent-cloud:dev}"; A="ac-rt-a-$$"; B="ac-rt-b-$$"; TMP=$(mktemp -d)
on_exit 'docker rm -f "$A" "$B" >/dev/null 2>&1 || true; rm -rf "$TMP"'
fail() { echo "FAIL: $*" >&2; exit 1; }
KEY=$(openssl rand -base64 32)
st() { worker_exec values -e AGENT_CLOUD_BACKUP_KEY="$2" "$1" node /opt/agent-cloud/state.mjs "${@:3}"; }
up() {
  docker run -d --platform linux/amd64 "${PROD_RUN[@]}" --name "$1" "$IMAGE" >/dev/null
  worker_exec none "$1" mkdir -p /tmp/agent-cloud
}
# Worker の exec と同じく、イメージの ENV を継がせず PATH だけを渡して起こす（Cloudflare の Durable Object Container の exec、docs/03）
t3() {
  worker_exec none "$1" sh -c 'exec env -i PATH="$PATH" /opt/agent-cloud/start-t3.sh'
  docker exec "$1" sh -c 'i=0; until curl -sf -o /dev/null http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.5; done' || fail "t3 が起きない"
}
up "$A"; t3 "$A"
[ "$(prod_exec "$A" sh -c 'tr "\0" "\n" < /proc/$(cat /tmp/agent-cloud/t3.pid)/environ | grep -cx T3CODE_TELEMETRY_ENABLED=false')" = 1 ] ||
  fail "ENV を継がない exec で起こした t3 に、T3CODE_TELEMETRY_ENABLED=false が届かない（T3 Code の利用統計が止まらない）"
# t3 とその子（会話と端末）は、exec の capability を受け継がず、setuid のファイルでも root になれない（start-t3.sh、docs/03）
privs() { docker exec "$A" sh -c 'grep -E "^(Cap(Inh|Prm|Eff|Amb)|NoNewPrivs)" /proc/$(cat /tmp/agent-cloud/t3.pid)/status | tr -d "\t" | tr "\n" " "'; }
[ "$(privs)" = "CapInh:0000000000000000 CapPrm:0000000000000000 CapEff:0000000000000000 CapAmb:0000000000000000 NoNewPrivs:1 " ] || fail "t3 が capability を持っている: $(privs)"
# as_t3 <台本>: t3 と同じ PATH と権限で動かす
as_t3() { docker exec -e "PATH=$(docker exec "$A" sh -c 'tr "\0" "\n" < /proc/$(cat /tmp/agent-cloud/t3.pid)/environ | sed -n "s/^PATH=//p"')" "$A" setpriv --no-new-privs "$@" 2>&1; }
BINS="git gh t3 claude codex agy node npm"
where() { as_t3 "$@" "for b in $BINS; do command -v \$b; done"; }
BEFORE=$(where sh -c)
docker exec "$A" sh -c "mkdir -p /tmp/pkg && cd /tmp/pkg && printf '#!/bin/sh\necho from-npm-global\n' > run.sh && chmod +x run.sh && node -e '
  const bin = Object.fromEntries([\"yonabe-roundtrip\", ...process.argv[1].split(\" \")].map((b) => [b, \"run.sh\"]));
  require(\"fs\").writeFileSync(\"package.json\", JSON.stringify({ name: \"yonabe-roundtrip\", version: \"1.0.0\", bin }))' '$BINS'"
OUT=$(as_t3 npm install -g --install-links --offline --no-audit --no-fund /tmp/pkg) || fail "会話から npm i -g が通らない: $OUT"
for sh in "sh -c" "bash -lc"; do
  # shellcheck disable=SC2086
  [ "$(as_t3 $sh yonabe-roundtrip)" = from-npm-global ] || fail "$sh から、npm i -g で入れた道具が見つからない"
  # shellcheck disable=SC2086
  [ "$(where $sh)" = "$BEFORE" ] || fail "$sh で、npm i -g の道具が本体かラッパーより先に見つかる: $(where $sh)"
done
TOKEN=$(worker_exec t3Token "$A" t3 auth session issue --token-only --ttl 1h --label roundtrip | tr -d '\r\n')
docker exec "$A" sh -c 'echo kept > ~/work/demo/kept.txt; mkdir -p ~/.claude; echo secret > ~/.claude/.credentials.json'
# 会話が読む権限を外したファイルとディレクトリも退避に入れる。保存の後、動いているコンテナの権限は元のままにする
docker exec "$A" sh -c 'mkdir -p ~/work/demo/locked/in; echo locked > ~/work/demo/locked/in/f; chmod 000 ~/work/demo/locked/in/f ~/work/demo/locked/in; chmod 311 ~/work/demo/locked'
# Codex と agy のログインと会話は残す。入れたバイナリと取り直せるものは残さない（docs/09）。値は偽物で、トークンの形にしない
AGY=/home/node/.t3/userdata/providers/antigravity/roundtrip/antigravity-acp
# plugins/cache は Codex が plugin を入れた先。ChatGPT のアカウントから取り直す remote の marketplace だけを外し、人が足したものと data は残す
REMOTE_PLUGINS="openai-curated-remote created-by-me-remote workspace-directory workspace-shared-with-me workspace-shared-with-me-private workspace-shared-with-me-unlisted"
KEPT_PLUGINS="openai-curated/github/01234567 roundtrip-market/roundtrip/local"
PLUGIN_STAGING=".remote-plugin-install-staging .marketplace-plugin-source-staging"
docker exec "$A" sh -c "umask 077; mkdir -p ~/.codex/sessions/2026/12/16 ~/.codex/packages/standalone ~/.codex/.tmp/plugins ~/.codex/plugins/data/roundtrip-roundtrip-market $AGY
  echo '{\"auth_mode\":\"chatgpt\",\"tokens\":{\"refresh_token\":\"roundtrip-fake\"}}' > ~/.codex/auth.json
  echo codex-session > ~/.codex/sessions/2026/12/16/rollout-roundtrip.jsonl
  echo agy-token > $AGY/roundtrip-token
  echo binary > ~/.codex/packages/standalone/codex; echo plugin > ~/.codex/.tmp/plugins/x; echo log > ~/.codex/logs_2.sqlite
  for m in $REMOTE_PLUGINS; do mkdir -p ~/.codex/plugins/cache/\$m/roundtrip/1.0.0 && echo remote > ~/.codex/plugins/cache/\$m/roundtrip/1.0.0/plugin.json; done
  for p in $KEPT_PLUGINS; do mkdir -p ~/.codex/plugins/cache/\$p && echo kept > ~/.codex/plugins/cache/\$p/plugin.json; done
  for s in $PLUGIN_STAGING; do mkdir -p ~/.codex/plugins/\$s/roundtrip && echo partial > ~/.codex/plugins/\$s/roundtrip/plugin.json; done
  echo plugin-data > ~/.codex/plugins/data/roundtrip-roundtrip-market/state"
# Codex の DB は、書き手が開いたまま WAL に行を残した状態で保存する
docker exec -d "$A" node -e 'const db = new (require("node:sqlite").DatabaseSync)("/home/node/.codex/state_5.sqlite"); db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x)"); db.prepare("INSERT INTO t VALUES (?)").run("codex-row"); setInterval(() => {}, 1e9)'
docker exec "$A" sh -c 'i=0; until [ -s ~/.codex/state_5.sqlite-wal ]; do i=$((i+1)); [ $i -gt 50 ] && exit 1; sleep 0.2; done' || fail "Codex の DB の試しの書き手が動かない"
# 1) t3 を動かしたままの保存（途中の保存）と、2) t3 を止めてからの保存の両方を、別の空のコンテナに戻す
st "$A" "$KEY" save --live
locked() { docker exec -u root "$1" stat -c '%a' /home/node/work/demo/locked /home/node/work/demo/locked/in /home/node/work/demo/locked/in/f | tr '\n' ' '; }
[ "$(locked "$A")" = "311 0 0 " ] || fail "保存で、会話のファイルの権限が変わった: $(locked "$A")"
docker cp -q "$A:/tmp/agent-cloud/save.bin" "$TMP/live.bin"
worker_exec none "$A" /opt/agent-cloud/stop-t3.sh
[ -z "$(docker exec "$A" sh -c 'pgrep -x t3 || true')" ] || fail "止めた後に t3 が残っている"
[ -z "$(docker exec -u root "$A" find /home/node /tmp/agent-cloud -xdev ! -user node)" ] || fail "node の持ち物でないファイルができている"
st "$A" "$KEY" save; docker cp -q "$A:/tmp/agent-cloud/save.bin" "$TMP/stopped.bin"
put() { chmod 644 "$2"; docker cp -q "$2" "$1:/tmp/agent-cloud/restore.bin"; docker exec -u 0 "$1" chown node /tmp/agent-cloud/restore.bin; }
for kind in live stopped; do
  grep -aq 'kept' "$TMP/$kind.bin" && fail "$kind: 退避が平文"
  up "$B"
  put "$B" "$TMP/$kind.bin"
  st "$B" "$(openssl rand -base64 32)" restore >/dev/null 2>&1 && fail "$kind: 違う鍵で戻せた"
  put "$B" "$TMP/$kind.bin"
  st "$B" "$KEY" restore
  [ "$(docker exec "$B" cat /home/node/work/demo/kept.txt)" = kept ] || fail "$kind: ファイルが戻らない"
  [ "$(docker exec "$B" cat /home/node/work/demo/locked/in/f 2>&1)" = locked ] || fail "$kind: 読む権限を外したファイルが戻らない"
  docker exec "$B" test ! -e /home/node/.claude/.credentials.json || fail "$kind: ログインの記録が退避に入っていた"
  [ "$(docker exec "$B" stat -c '%a %s' /home/node/.codex/auth.json 2>&1)" = "600 68" ] || fail "$kind: Codex のログインが戻らない"
  [ "$(docker exec "$B" cat /home/node/.codex/sessions/2026/12/16/rollout-roundtrip.jsonl 2>&1)" = codex-session ] || fail "$kind: Codex の会話が戻らない"
  [ "$(docker exec "$B" node -e 'console.log(new (require("node:sqlite").DatabaseSync)("/home/node/.codex/state_5.sqlite").prepare("SELECT x FROM t").get().x)' 2>&1)" = codex-row ] || fail "$kind: Codex の DB が戻らない"
  [ "$(docker exec "$B" stat -c '%a' "$AGY/roundtrip-token" 2>&1)" = 600 ] || fail "$kind: agy のログインが戻らない"
  docker exec "$B" sh -c 'test ! -e ~/.codex/packages && test ! -e ~/.codex/.tmp && test ! -e ~/.codex/logs_2.sqlite' || fail "$kind: Codex のバイナリか取り直せるものが退避に入っていた"
  for m in $REMOTE_PLUGINS; do docker exec "$B" test ! -e "/home/node/.codex/plugins/cache/$m" || fail "$kind: アカウントから取り直す plugin（${m}）が退避に入っていた"; done
  for p in $KEPT_PLUGINS; do [ "$(docker exec "$B" cat "/home/node/.codex/plugins/cache/$p/plugin.json" 2>&1)" = kept ] || fail "$kind: 作り直されない plugin（${p}）が戻らない"; done
  [ "$(docker exec "$B" cat /home/node/.codex/plugins/data/roundtrip-roundtrip-market/state 2>&1)" = plugin-data ] || fail "$kind: plugin の data が戻らない"
  for s in $PLUGIN_STAGING; do docker exec "$B" test ! -e "/home/node/.codex/plugins/$s" || fail "$kind: plugin を入れる途中の置き場（${s}）が退避に入っていた"; done
  docker exec "$B" test ! -e /home/node/.npm-global || fail "$kind: npm i -g で入れた道具が退避に入っていた"
  t3 "$B"
  # 元のコンテナで発行した t3 のトークンが、戻した DB でも通る = DB が戻っている
  docker exec "$B" curl -sf -H "authorization: Bearer $TOKEN" http://localhost:3780/api/auth/session | grep -q '"authenticated":true' || fail "$kind: t3 の DB が戻っていない"
  docker rm -f "$B" >/dev/null; echo "ok: $kind の保存から復元"
done
finish
