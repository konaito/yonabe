#!/bin/sh
# repo ごとの環境変数を Claude Code が扱う道具（/usr/local/bin/yonabe-env）。値は読まず、出さない。
#   yonabe-env [list]         この repo と、Yonabe の画面で保存した変数の名前
#   yonabe-env need NAME...   足りない変数の名前を Yonabe に知らせる。Durable Object が見回りで拾い、画面のその repo に出す
# repo の決め方は SessionStart の hook（repo-env-hook.sh --repo）と同じ。run のスレッドの repo は、Durable Object が run の記録から決め直す。
# 入力の名前は文に写さない。名前の欄に値を書き間違えたときに、値が Claude の文脈に出ないようにするため
export LC_ALL=C
RUN=/tmp/agent-cloud
NEED="$RUN/env-need"
HOOK=/opt/agent-cloud/repo-env-hook.sh
NAME_RE='^[A-Za-z_][A-Za-z0-9_]{0,127}$'
MAX_NAMES=20
# Worker が保存を断る名前（lib/repo-env.ts の RESERVED_NAMES と RESERVED_PREFIXES と同じ。test/repo-env.test.ts が比べる）。
# 知らせても保存できないので、その場で断り、別の名前を使うよう Claude に伝える
RESERVED="PATH HOME USER LOGNAME SHELL PWD OLDPWD SHLVL IFS PS4 ENV CDPATH TMPDIR TERM UID EUID PPID GROUPS SHELLOPTS NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS GITHUB_TOKEN DO_NOT_TRACK SSL_CERT_FILE SSL_CERT_DIR CURL_CA_BUNDLE REQUESTS_CA_BUNDLE HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY"
RESERVED_PREFIX="GIT_ GH_ ANTHROPIC_ CLAUDE T3CODE_ ACTION_ YONABE_ AGENT_CLOUD_ LD_ BASH"

usage() {
  echo "usage: yonabe-env [list] | yonabe-env need NAME..." >&2
  exit 2
}

repo_or_exit() {
  repo=$("$HOOK" --repo) && [ -n "$repo" ] && return 0
  echo "yonabe-env: could not tell the GitHub repository (run it inside a clone whose origin is on github.com)" >&2
  exit 1
}

valid_name() {
  case "$1" in ''|[!A-Za-z_]*|*[!A-Za-z0-9_]*) return 1 ;; esac
  [ "${#1}" -le 128 ]
}

reserved() {
  _u=$(printf '%s' "$1" | tr a-z A-Z)
  case " $RESERVED " in *" $_u "*) return 0 ;; esac
  for _p in $RESERVED_PREFIX; do case "$_u" in "$_p"*) return 0 ;; esac; done
  return 1
}

list() {
  repo_or_exit
  names=$(grep -E "$NAME_RE" "$RUN/env/$repo.names" 2>/dev/null | paste -sd ' ' -)
  echo "repo: $repo"
  echo "saved: ${names:-none}"
}

need() {
  [ $# -gt 0 ] || usage
  names=""
  for n in "$@"; do
    if ! valid_name "$n"; then
      echo "yonabe-env: a name is not valid (use letters, digits and _, not starting with a digit)" >&2
      exit 2
    fi
    if reserved "$n"; then
      echo "yonabe-env: Yonabe does not accept the name $n, because it would change how Yonabe or its guard works. Nothing was reported. Use another name in the code, or tell the user." >&2
      exit 2
    fi
    case " $names " in *" $n "*) ;; *) names="${names:+$names }$n" ;; esac
  done
  set -- $names
  if [ $# -gt "$MAX_NAMES" ]; then
    echo "yonabe-env: at most $MAX_NAMES names at a time" >&2
    exit 2
  fi
  repo_or_exit
  thread=$AGENT_THREAD
  case "$thread" in *[!A-Za-z0-9:._-]*) thread="" ;; esac
  [ "${#thread}" -le 200 ] || thread=""
  at=$(date +%s%3N)
  case "$at" in ''|*[!0-9]*) at=$(($(date +%s) * 1000)) ;; esac
  quoted=$(printf '"%s",' "$@")
  json=$(printf '{"repo":"%s","names":[%s],"thread":"%s","at":%s}' "$repo" "${quoted%,}" "$thread" "$at")
  mkdir -p "$RUN" || exit 1
  umask 077
  mkdir -p "$NEED" && chmod 700 "$NEED" || exit 1
  # take は *.json だけを読む。書き終えてから .json の名前に移す
  tmp=$(mktemp "$NEED/.need.XXXXXX") || exit 1
  if ! { printf '%s\n' "$json" >"$tmp" && mv -f "$tmp" "$NEED/$at-${tmp##*.}.json"; }; then
    rm -f "$tmp"
    echo "yonabe-env: could not record the names" >&2
    exit 1
  fi
  echo "Reported the missing variables for $repo to Yonabe: $*"
  echo "Ask the user to save them for $repo in the Yonabe web UI. Once saved, they are available from the next Bash command in this same session."
}

. /opt/agent-cloud/agent-context.sh
agent_context
claude_only yonabe-env

case "${1:-list}" in
  list) [ $# -le 1 ] || usage; list ;;
  need) shift; need "$@" ;;
  -h|--help) echo "usage: yonabe-env [list] | yonabe-env need NAME..."; exit 0 ;;
  *) usage ;;
esac
