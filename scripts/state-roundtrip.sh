#!/usr/bin/env bash
# コンテナの中の保存と復元（container/state.mjs）を、空のコンテナ2つで確かめる。Cloudflare にも Anthropic にも触らない。
# Worker の exec に当たるもの（t3 の起動と停止、保存、復元）は、本番と同じ capability の形で、Worker と同じ前置きを付けて動かす（scripts/prod-shape.sh）
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/prod-shape.sh
. scripts/on-exit.sh
IMAGE="${1:-agent-cloud:dev}"; A="ac-rt-a-$$"; B="ac-rt-b-$$"; C="ac-rt-c-$$"; TMP=$(mktemp -d)
on_exit 'docker rm -f "$A" "$B" "$C" >/dev/null 2>&1 || true; rm -rf "$TMP"'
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
  const bin = Object.fromEntries([\"action-roundtrip\", ...process.argv[1].split(\" \")].map((b) => [b, \"run.sh\"]));
  require(\"fs\").writeFileSync(\"package.json\", JSON.stringify({ name: \"action-roundtrip\", version: \"1.0.0\", bin }))' '$BINS'"
OUT=$(as_t3 npm install -g --install-links --offline --no-audit --no-fund /tmp/pkg) || fail "会話から npm i -g が通らない: $OUT"
for sh in "sh -c" "bash -lc"; do
  # shellcheck disable=SC2086
  [ "$(as_t3 $sh action-roundtrip)" = from-npm-global ] || fail "$sh から、npm i -g で入れた道具が見つからない"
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
# Codex の DB は、書き手が開いたまま WAL に行を残した状態で保存する。t3 が起こす Codex も同じ DB に WAL を作るので、WAL があることでは書き手を待てない（#89）
DB_FILE=/home/node/.codex/state_5.sqlite; ROW_AT=/tmp/codex-row.at
docker exec -d "$A" node -e 'const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { timeout: 5000 }); db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x)"); db.prepare("INSERT INTO t VALUES (?)").run("codex-row"); require("fs").writeFileSync(process.argv[2], String(Date.now())); setInterval(() => {}, 1e9)' "$DB_FILE" "$ROW_AT"
docker exec "$A" sh -c 'i=0; until [ -s "$1" ]; do i=$((i+1)); [ $i -gt 150 ] && exit 1; sleep 0.2; done; [ -s "$2-wal" ]' sh "$ROW_AT" "$DB_FILE" || fail "Codex の DB の試しの書き手が、行を WAL に書き終えない"
# 1) t3 を動かしたままの保存（途中の保存）と、2) t3 を止めてからの保存の両方を、別の空のコンテナに戻す
SAVED=$(st "$A" "$KEY" save --live); echo "$SAVED"
# 負なら、書き手が行を書き終える前に保存を始めている
MARGIN=$(docker exec "$A" node -e 'const fs = require("fs"); console.log(Math.round(fs.statSync("/tmp/agent-cloud/save.bin").mtimeMs - JSON.parse(process.argv[1]).ms - Number(fs.readFileSync(process.argv[2], "utf8"))))' "$SAVED" "$ROW_AT" 2>&1) || true
echo "live: 書き手が行を書き終えてから保存を始めるまで ${MARGIN}ms"
locked() { docker exec -u root "$1" stat -c '%a' /home/node/work/demo/locked /home/node/work/demo/locked/in /home/node/work/demo/locked/in/f | tr '\n' ' '; }
[ "$(locked "$A")" = "311 0 0 " ] || fail "保存で、会話のファイルの権限が変わった: $(locked "$A")"
docker cp -q "$A:/tmp/agent-cloud/save.bin" "$TMP/live.bin"
worker_exec none "$A" /opt/agent-cloud/stop-t3.sh
left=$(docker exec "$A" sh -c 'pgrep -x t3 || true'); [ -z "$left" ] || fail "止めた後に t3 が残っている"
owned=$(docker exec -u root "$A" find /home/node /tmp/agent-cloud -xdev ! -user node); [ -z "$owned" ] || fail "node の持ち物でないファイルができている"
st "$A" "$KEY" save; docker cp -q "$A:/tmp/agent-cloud/save.bin" "$TMP/stopped.bin"
put() { chmod 644 "$2"; docker cp -q "$2" "$1:/tmp/agent-cloud/restore.bin"; docker exec -u 0 "$1" chown node /tmp/agent-cloud/restore.bin; }
READ_ROW='console.log(new (require("node:sqlite").DatabaseSync)(process.argv[1]).prepare("SELECT x FROM t").get().x)'
INSPECT='const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: true });
  const q = (sql) => { try { return db.prepare(sql).all().map((r) => Object.values(r)[0]); } catch (e) { return String(e.message); } };
  console.log(JSON.stringify({ tables: q("SELECT name FROM sqlite_master"), rows: q("SELECT x FROM t"), integrity: q("PRAGMA integrity_check"), journal: q("PRAGMA journal_mode") }))'
db_files() { docker exec "$1" sh -c 'stat -c "%n=%s" ~/.codex/state_5.sqlite*' 2>&1 | tr '\n' ' '; }
note() { local name=$1 out code=0; shift; out=$("$@" 2>&1) || code=$?; echo "  $name: [$out] exit=$code" >&2; }
again() { up "$C"; put "$C" "$TMP/$1.bin"; st "$C" "$KEY" restore >/dev/null; db_files "$C"; docker exec "$C" node -e "$INSPECT" "$DB_FILE"; }
# 戻した Codex の DB から行を読む。読めなければ、保存、戻し、読みのどこで欠けたかを分けるものを出してから止める（#89）
codex_db() {
  local kind=$1 before got code=0
  before=$(db_files "$B") || true
  got=$(docker exec "$B" node -e "$READ_ROW" "$DB_FILE" 2>"$TMP/db.err") || code=$?
  echo "$kind: 戻した Codex の DB のファイル [$before]"
  if [ "$got" = codex-row ] && [ "$code" = 0 ] && [ ! -s "$TMP/db.err" ]; then return 0; fi
  echo "--- $kind: 戻した Codex の DB から行を読めない" >&2
  echo "  読んだ値: [$got] exit=$code stderr: [$(cat "$TMP/db.err")]" >&2
  echo "  読む前のファイル: [$before]" >&2
  note "読んだ後のファイル" db_files "$B"
  note "同じコンテナでもう一度読む" docker exec "$B" node -e "$READ_ROW" "$DB_FILE"
  note "戻した DB の中身" docker exec "$B" node -e "$INSPECT" "$DB_FILE"
  note "live の保存の出力" echo "$SAVED"
  note "書き手が行を書き終えてから live の保存を始めるまで（ms）" echo "$MARGIN"
  note "元のコンテナの書き手" docker exec "$A" pgrep -af state_5.sqlite
  note "元のコンテナのファイル" db_files "$A"
  note "元のコンテナの DB の中身" docker exec "$A" node -e "$INSPECT" "$DB_FILE"
  note "同じ退避を別の空のコンテナに戻したときのファイルと中身" again "$kind"
  fail "$kind: Codex の DB が戻らない"
}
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
  codex_db "$kind"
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

# main の ~/.claude のうち写す分だけを、別の台に広げる（state.mjs の claude-save と claude-apply、docs/10 の「main の設定を写す」）
M=/home/node/.claude/plugins/marketplaces/rt-market
docker exec "$A" sh -c "set -e; cd ~/.claude
  mkdir -p skills/rt-skill agents commands rules output-styles workflows hooks plugins/data/rt plugins/.trash/old projects/-home-node-work-demo todos agent-memory
  mkdir -p $M/.claude-plugin $M/plugins/rt-plugin/.claude-plugin $M/plugins/rt-plugin/skills/rt-plugin-skill
  printf -- '---\nname: rt-skill\ndescription: Roundtrip skill.\n---\nSay roundtrip.\n' > skills/rt-skill/SKILL.md
  printf -- '---\nname: rt-agent\ndescription: Roundtrip agent.\n---\nAgent.\n' > agents/rt-agent.md
  printf -- '---\ndescription: Roundtrip command.\n---\nCommand.\n' > commands/rt-command.md
  echo user-rules > CLAUDE.md; echo rule > rules/rt.md; echo style > output-styles/rt.md; echo flow > workflows/rt.md; echo '#!/bin/sh' > hooks/rt.sh
  echo plugin-state > plugins/data/rt/state; echo old > plugins/.trash/old/x
  echo conversation > projects/-home-node-work-demo/s.jsonl; echo history > history.jsonl; echo todo > todos/t.json; echo memory > agent-memory/m.md
  ln -s ../projects skills/rt-link
  printf '{\"name\":\"rt-market\",\"owner\":{\"name\":\"roundtrip\"},\"plugins\":[{\"name\":\"rt-plugin\",\"source\":\"./plugins/rt-plugin\",\"description\":\"Roundtrip plugin.\"}]}' > $M/.claude-plugin/marketplace.json
  printf '{\"name\":\"rt-plugin\",\"version\":\"1.0.0\",\"description\":\"Roundtrip plugin.\"}' > $M/plugins/rt-plugin/.claude-plugin/plugin.json
  printf -- '---\nname: rt-plugin-skill\ndescription: Skill from the roundtrip plugin.\n---\nPlugin.\n' > $M/plugins/rt-plugin/skills/rt-plugin-skill/SKILL.md
  cd /tmp && claude plugin marketplace add $M >/dev/null && claude plugin install rt-plugin@rt-market >/dev/null" || fail "写すものを作れない"
docker exec "$A" node -e '
  const fs = require("fs"), f = "/home/node/.claude/settings.json", j = JSON.parse(fs.readFileSync(f, "utf8"));
  Object.assign(j, { env: { RT_ENV: "rt-env-value" }, apiKeyHelper: "echo rt-helper-value", model: "claude-haiku-5-5",
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/home/node/rt-missing-hook.sh" }, { type: "http", url: "https://example.com/hook", headers: { Authorization: "Bearer rt-hook-value" } }] }] } });
  j.extraKnownMarketplaces.other = { source: { source: "url", url: "https://example.com/m.json", headers: { Authorization: "Bearer rt-market-value" } } };
  fs.writeFileSync(f, JSON.stringify(j, null, 2));'
# claude の最初の知らせ（init）を待って止める。モデルには届かない宛先を渡す
init() {
  docker exec "$1" sh -c 'cd /tmp; ANTHROPIC_API_KEY=sk-ant-api03-roundtrip ANTHROPIC_BASE_URL=http://127.0.0.1:9 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude -p --output-format stream-json --verbose hi > /tmp/init.jsonl 2>/dev/null & p=$!
    i=0; until grep -q "\"subtype\":\"init\"" /tmp/init.jsonl; do i=$((i+1)); [ $i -gt 900 ] && break; sleep 0.2; done; kill $p 2>/dev/null; wait $p 2>/dev/null; grep "\"subtype\":\"init\"" /tmp/init.jsonl'
}
# Claude Code は会話のたびに plugins/store と、GitHub から入れた plugin の .in_use を書き直す。.in_use は手元の marketplace ではできないので、形だけ作る
init "$A" >/dev/null
docker exec "$A" test -d /home/node/.claude/plugins/store || fail "claude を起こしても plugins/store ができない。写す分から外すものを見直す"
docker exec "$A" sh -c 'for d in ~/.claude/plugins/cache/rt-market/rt-plugin/*/; do mkdir "$d.in_use"; done' || fail ".in_use を作れない"
CKEY=$(openssl rand -base64 32)
OUT=$(st "$A" "$CKEY" claude-save "") || fail "写しを作れない"
FP=$(printf '%s' "$OUT" | jq -r 'select(.changed == true) | .fingerprint')
[ -n "$FP" ] || fail "写しができない: $OUT"
docker cp -q "$A:/tmp/agent-cloud/claude-config.bin" "$TMP/claude.bin"
grep -aq 'Say roundtrip' "$TMP/claude.bin" && fail "写しが平文"
[ "$(st "$A" "$(openssl rand -base64 32)" claude-save "$FP" | jq -r .changed)" = false ] || fail "写す分が変わっていないのに、写しを作り直した"
init "$A" >/dev/null
docker exec "$A" sh -c 'for d in ~/.claude/plugins/cache/rt-market/rt-plugin/*/; do mkdir -p "$d.in_use"; touch "$d.in_use/1"; done; touch ~/.claude/plugins/store/rt'
[ "$(st "$A" "$(openssl rand -base64 32)" claude-save "$FP" | jq -r .changed)" = false ] || fail "claude を起こしただけで、写しを作り直した"
putc() { chmod 644 "$2"; docker cp -q "$2" "$1:/tmp/agent-cloud/claude-config-in.bin"; docker exec -u 0 "$1" chown node /tmp/agent-cloud/claude-config-in.bin; }
up "$B"
docker exec "$B" sh -c 'mkdir -p ~/.claude/projects/unit ~/.claude/skills/stale && echo unit-conversation > ~/.claude/projects/unit/s.jsonl && echo stale > ~/.claude/skills/stale/SKILL.md'
putc "$B" "$TMP/claude.bin"
st "$B" "$(openssl rand -base64 32)" claude-apply >/dev/null 2>&1 && fail "違う鍵で写しを広げられた"
docker exec "$B" test -e /home/node/.claude/skills/stale/SKILL.md || fail "広げられなかった写しで、台の skill が消えた"
putc "$B" "$TMP/claude.bin"
st "$B" "$CKEY" claude-apply >/dev/null || fail "写しを広げられない"
for f in skills/rt-skill/SKILL.md agents/rt-agent.md commands/rt-command.md CLAUDE.md rules/rt.md output-styles/rt.md workflows/rt.md hooks/rt.sh plugins/installed_plugins.json plugins/known_marketplaces.json plugins/marketplaces/rt-market/.claude-plugin/marketplace.json; do
  docker exec "$B" test -f "/home/node/.claude/$f" || fail "写すもの（${f}）が台に無い"
done
docker exec "$B" sh -c 'ls -d ~/.claude/plugins/cache/rt-market/rt-plugin/*/skills' >/dev/null || fail "入れた plugin が台に無い"
for f in .credentials.json projects/-home-node-work-demo history.jsonl todos agent-memory plugins/data plugins/.trash plugins/store skills/stale; do
  docker exec "$B" test ! -e "/home/node/.claude/$f" || fail "写さないもの（${f}）が台にある"
done
in_use=$(docker exec "$B" find /home/node/.claude -name .in_use); [ -z "$in_use" ] || fail "写さないもの（.in_use）が台にある"
[ "$(docker exec "$B" cat /home/node/.claude/projects/unit/s.jsonl)" = unit-conversation ] || fail "写しを広げて、台の会話の記録が消えた"
[ "$(docker exec "$B" readlink /home/node/.claude/skills/rt-link)" = ../projects ] || fail "symlink がそのまま写らない"
docker exec "$B" grep -rl -e rt-env-value -e rt-helper-value -e rt-hook-value -e rt-market-value /home/node/.claude && fail "settings.json の値か、値を作る命令が写った"
[ "$(docker exec "$B" node -e '
  const j = require("/home/node/.claude/settings.json"), h = j.hooks.PreToolUse[0].hooks;
  console.log([j.model, j.enabledPlugins["rt-plugin@rt-market"], h[0].command, "headers" in h[1], "env" in j, "apiKeyHelper" in j, "headers" in j.extraKnownMarketplaces.other.source].join(" "))')" = "claude-haiku-5-5 true /home/node/rt-missing-hook.sh false false false false" ] ||
  fail "settings.json で落とす欄と残す欄が違う"
# 写した台の claude の init に、写した skill、エージェント、コマンド、plugin が出る
INIT=$(init "$B")
printf '%s' "$INIT" | jq -e '(.skills | index("rt-skill")) and (.agents | index("rt-agent")) and (.slash_commands | index("rt-command")) and (.plugins | map(.name) | index("rt-plugin"))' >/dev/null ||
  fail "写した台の claude に、skill、エージェント、コマンド、plugin が出ない: $(printf '%s' "$INIT" | jq -c '{skills, agents, plugins: [.plugins[]?.name]}' 2>&1 | head -c 600)"
# 台の退避には写す分を入れない。起こすたびに main の写しで置き換えるため
UKEY=$(openssl rand -base64 32)
st "$B" "$UKEY" save --no-claude-config >/dev/null
docker cp -q "$B:/tmp/agent-cloud/save.bin" "$TMP/unit.bin"
docker rm -f "$B" >/dev/null; up "$B"
put "$B" "$TMP/unit.bin"; st "$B" "$UKEY" restore >/dev/null
[ "$(docker exec "$B" cat /home/node/.claude/projects/unit/s.jsonl)" = unit-conversation ] || fail "台の退避に会話の記録が無い"
for f in settings.json CLAUDE.md skills agents commands plugins hooks; do docker exec "$B" test ! -e "/home/node/.claude/$f" || fail "台の退避に写す分（${f}）が入った"; done
# symlink の settings.json はたどらない。たどると、リンクの先（Codex のログイン）が写しに入る
docker exec "$A" sh -c 'cd ~/.claude && rm settings.json && ln -s ../.codex/auth.json settings.json'
CKEY=$(openssl rand -base64 32)
st "$A" "$CKEY" claude-save "$FP" >/dev/null || fail "symlink の settings.json で写しを作れない"
docker cp -q "$A:/tmp/agent-cloud/claude-config.bin" "$TMP/claude.bin"
putc "$B" "$TMP/claude.bin"; st "$B" "$CKEY" claude-apply >/dev/null || fail "symlink の settings.json の写しを広げられない"
[ "$(docker exec "$B" readlink /home/node/.claude/settings.json)" = ../.codex/auth.json ] || fail "settings.json の symlink がそのまま写らない"
docker exec "$B" grep -rl roundtrip-fake /home/node/.claude && fail "symlink の先の Codex のログインが写った"
docker rm -f "$B" >/dev/null; echo "ok: main の ~/.claude の写し"
finish
