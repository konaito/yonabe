#!/usr/bin/env bash
# Claude の鍵と GitHub のトークンの値が、コンテナの中のどこからも読めないことを確かめる。
# 手元の vite（DEV_NO_AUTH=1）に画面と同じ API で値を保存し、コンテナを起こし、中を root で探す。
# 本番の exec は、root と同じ capability を持って始まる（Cloudflare の durable_object の方式）。会話と Worker の命令からは外してある（docs/03）が、
# node で読めないことではなく、root でも見つからないことを合格にする。
#
#   AC_URL=http://localhost:5325 scripts/secret-reach-check.sh
#
# 値
#   GitHub  `gh auth token` の本物（GitHub の /user で確かめてから保存されるため）。AC_GH_TOKEN_FILE で替えられる
#   Claude  setup-token の形の偽の値（形だけ確かめて保存される）。Anthropic には届かない
# 値は出力に出さない。見つかった場所だけを出す
#
# 見る場所
#   (a) ファイル: / の下の全部（/proc、/sys、/dev を除く）
#   (b) プロセス: 全部の /proc/<pid>/environ と cmdline。t3 の環境は、Claude Code とその Bash の子が受け継ぐ
#
# 終わったら、保存した値を消してコンテナを止める。見つかれば終了コード 1
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
URL="${AC_URL:-http://localhost:5325}"
# 保存してある鍵とトークンを上書きして消すので、手元の開発サーバーにだけ向ける
case "$URL" in http://localhost:*|http://127.0.0.1:*) ;; *) echo "AC_URL は手元（http://localhost:<port>）にしてください: $URL" >&2; exit 2 ;; esac
NAME="$(node -e 'try{console.log(require("./action.config.json").name)}catch{console.log("action")}')"

if [ -n "${AC_GH_TOKEN_FILE:-}" ]; then GH_VALUE="$(cat "$AC_GH_TOKEN_FILE")"; else GH_VALUE="$(gh auth token)"; fi
[ -n "$GH_VALUE" ] || { echo "GitHub のトークンが空" >&2; exit 2; }
CLAUDE_VALUE="sk-ant-oat01-actionCanary$(openssl rand -hex 24)"

api() { curl -sS -f -X "$1" "$URL$2" -H "origin: $URL" -H 'content-type: application/json' ${3:+--data-binary "$3"}; }
cleanup() {
  api DELETE /action/api/claude >/dev/null 2>&1 || true
  api DELETE /action/api/github/tokens '{"owner":null}' >/dev/null 2>&1 || true
  api POST /action/api/stop >/dev/null 2>&1 || true
}
on_exit 'cleanup; rm -f "${MARK:-}"'

# 値を保存すると、動いているコンテナは止まる。止まりきってから起こす
wait_phase() { # <phase> <回数>
  local i
  for i in $(seq 1 "$2"); do
    phase="$(api GET /action/api/status | jq -r .phase)"
    [ "$phase" = "$1" ] && return 0
    sleep 2
  done
  return 1
}
echo "## 保存して起動する（${URL}、${NAME}）"
api POST /action/api/stop >/dev/null 2>&1 || true
wait_phase stopped 90 || { echo "止まらなかった（${phase}）" >&2; exit 2; }
api PUT /action/api/claude "$(jq -nc --arg v "$CLAUDE_VALUE" '{value:$v}')" | jq -c '{ok,kind}'
api PUT /action/api/github/tokens "$(jq -nc --arg v "$GH_VALUE" '{token:$v}')" | jq -c '{ok,kind}'
wait_phase stopped 90 || { echo "止まらなかった（${phase}）" >&2; exit 2; }
api POST /action/api/start | jq -c '{ok}'
wait_phase running 150 || { echo "running にならなかった（${phase}）" >&2; api GET /action/api/status | jq -c '{phase,lastError}' >&2; exit 2; }

C="$(docker ps --format '{{.Names}}' | grep -E "^workerd-[0-9a-f]+-${NAME}-[A-Za-z]+Sandbox-[0-9a-f]+$" | head -1)"
[ -n "$C" ] || { echo "コンテナが見つからない（名前に ${NAME} を含むもの）" >&2; exit 2; }
echo "コンテナ: $C"

MARK="$(mktemp)"
bad=0
check() { # <名前> <値>
  local hits
  hits="$(printf '%s\n' "$2" | scripts/container-scan.sh "$C")"
  if [ -z "$hits" ]; then
    echo "ok: $1 はコンテナのどこにも無い"
  else
    echo "FAIL: $1 を読める場所がある"
    echo "$hits" | sed 's/^/    /'
    bad=1
  fi
}

echo "## コンテナの中を root で探す"
check "GitHub のトークン" "$GH_VALUE"
check "Claude の setup-token" "$CLAUDE_VALUE"

echo "## Claude Code の Bash と同じ利用者（node）から見えるもの（値でなく目印なら ok）"
NODE_READ='kind() { case "$1" in action-github-placeholder-*|sk-ant-*-action-placeholder-*) echo action-placeholder ;; *) echo value ;; esac; }
for f in /tmp/agent-cloud/github/default /tmp/agent-cloud/github/tokens/*; do [ -s "$f" ] && echo "$f $(kind "$(cat "$f")")"; done
p=$(cat /tmp/agent-cloud/t3.pid 2>/dev/null) && tr "\0" "\n" < /proc/$p/environ 2>/dev/null | grep -E "^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)=" | while IFS== read -r k v; do echo "t3 の環境の $k $(kind "$v")"; done
true'
docker exec -u node "$C" sh -c "$NODE_READ" | while IFS= read -r line; do
  case "$line" in *" action-placeholder") echo "    ok（目印）: ${line% *}" ;; *) echo "    FAIL（値）: ${line% *}"; echo x > "$MARK" ;; esac
done
[ -s "$MARK" ] && bad=1

if [ "$bad" = 0 ]; then echo "PASS"; else echo "FAIL"; exit 1; fi
finish
