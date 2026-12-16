#!/usr/bin/env bash
# コンテナの Claude Code が api.anthropic.com に送り、Worker（lib/egress.ts）が断る要求を、手元の Docker で数える（docs/03）。
# Claude Code か t3 の版を上げたとき、managed settings の env を変えたときに流す。鍵は要らず、課金もされない。
# コンテナはネットワークを切って起こし、Anthropic、GitHub、Datadog などの名前をコンテナの中の偽の上流
# （scripts/egress-quiet/upstream.ts）に向ける。偽の上流は lib/egress.ts の relay() で断るかを決める。
# 1回ごとにコンテナを起こし直し、t3 を立て、API の run と同じ t3 thread start でターンを1回流し、終わってから決めた秒数だけ待つ。
#   scripts/egress-quiet-check.sh [--no-build] [回数（既定 3）] [待つ秒数（既定 60）]
#   EQ_SETTINGS=<file>    イメージの managed-settings.json の代わりに置く（設定を1つずつ試すとき）
#   EQ_UNSET="A B"        t3 を立てる exec の環境変数から外す名前（本番の exec に届かない変数を試すとき）
#   EQ_OUT=<dir>          1回ごとの記録（JSON Lines）を置く場所。既定は一時ディレクトリ
#   EQ_LABEL=<名前>       記録のファイル名の頭
#   EQ_IMAGE=<名前>       使うイメージ（既定 yonabe:egress-quiet）
#   EQ_AUTH=api-key       預ける Claude の値を APIキーにする（既定は setup-token）
# 出力の refused は Worker が 403 で断った要求、warned は Workers Logs に出る egress refused の行の数
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE="${EQ_IMAGE:-yonabe:egress-quiet}"
BUILD=1
[ "${1:-}" = --no-build ] && { BUILD=0; shift; }
TIMES="${1:-3}"
WAIT="${2:-60}"
OUT="${EQ_OUT:-$(mktemp -d)}"
LABEL="${EQ_LABEL:-run}"
mkdir -p "$OUT"
[ "$BUILD" = 1 ] && docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null

UP="$(mktemp -d)"
C=""
trap '[ -n "$C" ] && docker rm -f "$C" >/dev/null 2>&1; rm -rf "$UP"' EXIT
bun build --target node --outfile "$UP/upstream.mjs" scripts/egress-quiet/upstream.ts >/dev/null
AUTH="${EQ_AUTH:-setup-token}"
case "$AUTH" in setup-token) VAR=CLAUDE_CODE_OAUTH_TOKEN ;; api-key) VAR=ANTHROPIC_API_KEY ;; *) echo "EQ_AUTH は setup-token か api-key" >&2; exit 2 ;; esac
TOKEN="$(bun -e "import { CLAUDE_PLACEHOLDER } from './lib/egress'; console.log(CLAUDE_PLACEHOLDER['$AUTH'])")"
HOSTS="api.anthropic.com github.com api.github.com uploads.github.com claude.ai platform.claude.com statsig.anthropic.com
  http-intake.logs.us5.datadoghq.com browser-intake-us5-datadoghq.com downloads.claude.ai mcp-proxy.anthropic.com"
SAN=""
for h in $HOSTS; do SAN="${SAN:+$SAN,}DNS:$h"; done

root() { docker exec -u root "$C" sh -c "$1"; }
node_() { docker exec -u node "$C" sh -c "$1"; }

for i in $(seq 1 "$TIMES"); do
  C="yonabe-egress-quiet-$$-$i"
  docker run -d --platform linux/amd64 --network none --name "$C" "$IMAGE" >/dev/null
  root "mkdir -p /eq /etc/cloudflare/certs && for h in $(echo $HOSTS); do echo \"127.0.0.1 \$h\" >> /etc/hosts; done"
  docker cp "$UP/upstream.mjs" "$C:/eq/upstream.mjs"
  if [ -n "${EQ_SETTINGS:-}" ]; then
    docker cp "$EQ_SETTINGS" "$C:/etc/claude-code/managed-settings.json"
    root 'chown root:root /etc/claude-code/managed-settings.json && chmod 644 /etc/claude-code/managed-settings.json'
  fi
  root "cd /eq && openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 1 -subj /CN=egress-quiet-ca -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign 2>/dev/null \
    && openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj /CN=api.anthropic.com 2>/dev/null \
    && printf 'subjectAltName=$SAN\nextendedKeyUsage=serverAuth\n' > ext.cnf \
    && openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 1 -extfile ext.cnf 2>/dev/null \
    && cp ca.crt /etc/cloudflare/certs/cloudflare-containers-ca.crt && cp ca.crt /usr/local/share/ca-certificates/yonabe-egress.crt && update-ca-certificates >/dev/null 2>&1"
  docker exec -d -u root -e EQ_AUTH="$AUTH" "$C" node /eq/upstream.mjs /eq/server.crt /eq/server.key /eq/log.jsonl
  root 'i=0; until [ -s /eq/log.jsonl ]; do i=$((i+1)); [ $i -gt 50 ] && exit 1; sleep 0.2; done'

  docker exec -u node -e "$VAR=$TOKEN" -e EQ_UNSET="${EQ_UNSET:-}" "$C" sh -c 'for v in $EQ_UNSET; do unset "$v"; done; unset EQ_UNSET; exec /opt/agent-cloud/start-t3.sh' >/dev/null
  node_ 'i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.5; done'
  node_ 't3 project add /home/node/work/demo >/dev/null'
  status="$(printf 'Reply only: ok\n' | docker exec -i -u node "$C" sh -c "cat > /tmp/eq.md && t3 thread start /home/node/work/demo - --worktree main --branch eq/t$i --title eq --provider claudeAgent --model claude-haiku-5-5 --wait --json < /tmp/eq.md" |
    tail -1 | node -e 'try{console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).status)}catch{console.log("unknown")}')"
  dnt="$(node_ 'n=0; for p in $(pgrep -x claude); do tr "\0" "\n" < /proc/$p/environ | grep -q "^DO_NOT_TRACK=" && n=$((n+1)); done; echo "$(pgrep -x claude | wc -l),$n"')"
  sleep "$WAIT"
  node_ '/opt/agent-cloud/stop-t3.sh >/dev/null 2>&1 || true'
  sleep 2
  f="$OUT/$LABEL-$i.jsonl"
  docker exec "$C" cat /eq/log.jsonl > "$f"
  docker rm -f "$C" >/dev/null; C=""
  node -e '
    const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const key = (l) => `${l.method} ${l.host}${l.path}${l.auth && l.auth !== "placeholder" ? ` (${l.auth})` : ""}`;
    const by = (o) => Object.entries(lines.filter((l) => l.outcome === o).reduce((m, l) => ((m[key(l)] = (m[key(l)] ?? 0) + 1), m), {}));
    const refused = by("refused"), warned = lines.filter((l) => l.warn).length;
    console.log(`${process.argv[2]} turn=${process.argv[3]} claude(processes,with DO_NOT_TRACK)=${process.argv[4]} refused=${refused.reduce((s, [, n]) => s + n, 0)} warned=${warned}`);
    for (const [k, n] of refused) console.log(`  refused ${n} ${k}`);
    for (const [k, n] of by("relayed")) console.log(`  relayed ${n} ${k}`);
    for (const [k, n] of by("direct")) console.log(`  direct  ${n} ${k}`);
    for (const [k, n] of by("error")) console.log(`  error   ${n} ${k}`);
  ' "$f" "$LABEL-$i" "$status" "$dnt"
done
echo "記録: $OUT"
