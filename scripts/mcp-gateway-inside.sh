#!/bin/sh
# 外部の MCP の中継を、コンテナの中から確かめる。本番のコンテナには docker exec が無いので、t3 の画面の端末で流す（features/mcp-gateway.md）。
#
#   scripts/cloud.sh term "$PWD/scripts/mcp-gateway-inside.sh" <png> <命令>
#
#   none             登録の無い名前へ送る。名前の引き方、断り方、置かれた設定のファイルを出す
#   tools <サーバ>   置かれた設定、get_me、許していない create_repository（名前は空で、作れない）、tools/list の数
#   get-me <サーバ>  get_me だけ。API の run の前、間、後に流す
#   scan <SHA-256>   上流のトークンを、全部のファイルとプロセスから探す。値は渡さず、形の合う文字列の SHA-256 を比べる
#
# トークンの値は受け取らず、出さない。get_me の login は出る
GATEWAY=https://mcp-gateway.internal
SETTINGS=/etc/claude-code/managed-settings.d
PATTERN='gh[a-z]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}'

post() { curl -sS -m 60 -X POST "$GATEWAY/$1" -H 'content-type: application/json' -H 'mcp-protocol-version: 2025-06-18' --data "$2"; }
rpc() {
  post "$1" "$2" | sed -n 's/^data: //;/^{/p' | node -e '
    const m = JSON.parse(require("fs").readFileSync(0, "utf8")), r = m.result;
    const login = () => { try { return JSON.parse(r.content[0].text).login; } catch { return String(r.content?.[0]?.text).slice(0, 200); } };
    console.log(JSON.stringify(m.error ? { error: m.error.message } : r.tools ? { count: r.tools.length, has_create_repository: r.tools.some((t) => t.name === "create_repository") } : { isError: !!r.isError, login: login() }));'
}
get_me() { rpc "$1" '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_me","arguments":{}}}'; }
sums() { grep -aoE "$PATTERN" | sort -u | while read -r v; do printf %s "$v" | sha256sum | cut -d' ' -f1; done; }

command="$1"; target="$2"
case "$command" in tools | get-me | scan) [ -n "$target" ] || { echo "$command に渡す値が無い" >&2; exit 2; } ;; esac
echo "== $command $(date -u +%FT%TZ) uid=$(id -u)"
case "$command" in
  none)
    echo "-- DNS:"; getent hosts mcp-gateway.internal || echo "引けない"
    echo "-- settings:"; ls "$SETTINGS" 2>&1
    echo "-- initialize:"; post none '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}'; echo ;;
  tools)
    echo "-- settings:"; cat "$SETTINGS/50-yonabe-mcp.json"; echo
    echo "-- get_me:"; get_me "$target"
    echo "-- create_repository:"; rpc "$target" '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"create_repository","arguments":{"name":""}}}'
    echo "-- tools/list:"; rpc "$target" '{"jsonrpc":"2.0","id":4,"method":"tools/list"}' ;;
  get-me) get_me "$target" ;;
  scan)
    work=$(mktemp -d)
    planted="gho_$(head -c 400 /dev/urandom | tr -dc A-Za-z0-9 | head -c 36)"
    control=$(printf %s "$planted" | sha256sum | cut -d' ' -f1)
    printf 'x=%s\n' "$planted" > "$work/control"; YONABE_SCAN_CONTROL="$planted" sleep 900 & sleeper=$!
    planted=
    tally() {
      for h in $1; do
        case $h in "$target") upstream=$((upstream + 1)); echo "FOUND $2" ;; "$control") found=$((found + 1)) ;; *) other=$((other + 1)) ;; esac
      done
    }
    upstream=0; found=0; other=0; procs=0; unreadable=0
    for p in /proc/[0-9]*; do
      [ -d "$p" ] || continue; procs=$((procs + 1))
      cat "$p/environ" >/dev/null 2>&1 || unreadable=$((unreadable + 1))
      tally "$(cat "$p/environ" "$p/cmdline" 2>/dev/null | tr '\0' '\n' | sums)" "$p"
    done
    kill "$sleeper"
    echo "processes=$procs unreadable=$unreadable upstream=$upstream control=$found other=$other"
    grep -rlaE --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev "$PATTERN" / > "$work/files" 2> "$work/errors"
    upstream=0; found=0; other=0
    while read -r f; do tally "$(sums < "$f")" "$f"; done < "$work/files"
    echo "files=$(wc -l < "$work/files") unreadable=$(wc -l < "$work/errors") upstream=$upstream control=$found other=$other"
    rm -rf "$work" ;;
  *) echo "知らない命令: $command" >&2; exit 2 ;;
esac
echo "== end"
