#!/bin/sh
# gh のラッパー（/usr/local/bin/gh。本物は /usr/bin/gh）。呼ばれるたびに、相手の repo の owner の目印を GH_TOKEN に入れる。
# 目印は値でなく、Worker が本物に替える（docs/03）。
# owner は、-R と --repo、GH_REPO、gh api と gh repo の引数、URL、今の repo の origin の順に探す。
# owner が分からないときは default を使う。t3 の PR ボタンは、repo の外で `gh auth token` を呼ぶのでここに当たる（docs/03）
#
# Claude Code の作業のとき（/opt/agent-cloud/agent-context.sh で見分ける）は、先に歯止め（hooks/guard.mjs）で引数を見る。
# PR のマージ、ref の書き換え、repo の設定の変更、トークンの読み出しと、run のスレッドでは対象の repo 以外への書き込みを止める。
# 本人が t3 の画面のボタンで動かす gh（t3 のサーバーが呼ぶ `gh auth token` など）はそのまま通す
. /opt/agent-cloud/agent-context.sh
agent_context
if [ "$AGENT" = 1 ]; then
  AGENT_CLOUD_GH_RUN_REPO=$RUN_REPO node /opt/agent-cloud/hooks/guard.mjs gh "$@" || exit 2
  # gh が起こす pager、editor、browser は GH_TOKEN を受け継ぐ。設定やコマンドの前の代入で別のものに替えさせない
  export GH_PAGER=cat GH_EDITOR=false GH_BROWSER=false PAGER=cat
fi
DIR=/tmp/agent-cloud/github
[ -s "$DIR/default" ] || exec /usr/bin/gh "$@"
first() { # owner/repo、URL、git@ の形から owner を取り出す
  r=${1#https://}; r=${r#git@}; r=${r#github.com/}; r=${r#github.com:}
  case "$r" in */*) printf '%s' "${r%%/*}" ;; esac
}
owner=""; prev=""
for a in "$@"; do
  case "$prev" in -R|--repo) owner=$(first "$a"); break ;; esac
  case "$a" in --repo=*) owner=$(first "${a#--repo=}"); break ;; -R?*) owner=$(first "${a#-R}"); break ;; esac
  prev=$a
done
[ -z "$owner" ] && [ -n "${GH_REPO:-}" ] && owner=$(first "$GH_REPO")
if [ -z "$owner" ]; then
  case "${1:-}" in
    api) for a in "$@"; do case "$a" in repos/*/*|/repos/*/*|orgs/*|/orgs/*) r=${a#/}; r=${r#*/}; owner=${r%%[/?]*}; break ;; esac; done ;;
    repo) case "${3:-}" in -*|'') ;; */*) owner=$(first "$3") ;; esac ;;
    *) case "${3:-}" in https://github.com/*) owner=$(first "$3") ;; esac ;;
  esac
fi
if [ -z "$owner" ]; then
  url=$(git remote get-url origin 2>/dev/null || true)
  case "$url" in https://github.com/*|*@github.com:*) owner=$(first "$url") ;; esac
fi
key=$(printf '%s' "$owner" | tr 'A-Z' 'a-z')
case "$key" in *[!a-z0-9-]*) key="" ;; esac
file="$DIR/default"
if [ -n "$key" ]; then
  if [ -s "$DIR/tokens/$key" ]; then file="$DIR/tokens/$key"
  elif [ -s "$DIR/tokens/_any" ]; then file="$DIR/tokens/_any"
  else echo "action app: no GitHub token for ${owner}. Trying the default token. For private repositories and writes, add one on the action page with ${owner} as the owner" >&2
  fi
fi
GH_TOKEN=$(cat "$file")
export GH_TOKEN
exec /usr/bin/gh "$@"
