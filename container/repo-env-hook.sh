#!/bin/sh
# managed settings の SessionStart の hook（/opt/agent-cloud/repo-env-hook.sh）。repo ごとの環境変数をそのセッションの Bash に渡す。
# CLAUDE_ENV_FILE には、/tmp/agent-cloud/env/<owner>/<repo>.sh を読む1行だけを書き、値は書かない。CLAUDE_ENV_FILE は HOME の下にあり、退避に入るため。
# Claude Code は CLAUDE_ENV_FILE を Bash のたびに読むので、Worker が値を書き直すと、同じセッションの次の Bash から新しい値になる（実測）。
# 標準出力は Claude の文脈に入る。どんな失敗でもセッションを止めないよう、hook としては終了コード0で終える。
#   repo-env-hook.sh          hook として動く
#   repo-env-hook.sh --repo   repo（小文字の owner/repo）を出すだけ。yonabe-env が同じ決め方を使う。決まらなければ終了コード1
# パスは agent-context.sh と同じく固定にし、環境変数で差し替えさせない
export LC_ALL=C
DIR=/tmp/agent-cloud/env
NAME_RE='^[A-Za-z_][A-Za-z0-9_]{0,127}$'

# repo-env.mjs の REPO を小文字にした形。パスと、Bash のたびに実行される1行に使うので、../ のようなものはここで落とす
valid_repo() {
  case "$1" in */*/*|*[!a-z0-9._/-]*) return 1 ;; */*) ;; *) return 1 ;; esac
  _o=${1%%/*} _r=${1#*/}
  case "$_o" in ''|-*|*[!a-z0-9-]*) return 1 ;; esac
  case "$_r" in ''|.|..) return 1 ;; esac
  [ "${#_o}" -le 39 ] && [ "${#_r}" -le 100 ]
}

# run のスレッドなら run のファイルの repo、ほかは cwd の origin
repo_here() {
  [ -r /opt/agent-cloud/agent-context.sh ] || return 1
  . /opt/agent-cloud/agent-context.sh
  agent_context
  case "$AGENT_KIND" in codex|agy) return 1 ;; esac
  _repo=$RUN_REPO
  if [ -z "$_repo" ] || [ "$_repo" = - ]; then
    _repo=$(github_repo_of "$(git -C "$PWD" remote get-url origin 2>/dev/null)")
  fi
  valid_repo "$_repo" || return 1
  printf '%s\n' "$_repo"
}

if [ "${1:-}" = --repo ]; then
  repo_here
  exit
fi

[ -t 0 ] || cat >/dev/null 2>&1
repo=$(repo_here) || exit 0
[ -n "${CLAUDE_ENV_FILE:-}" ] || exit 0
file="$DIR/$repo.sh"
line="if [ -r '$file' ]; then . '$file'; fi"
# resume と compact でも走るので、同じ行は足さない。前の行が改行で終わっていなければ、つながらないよう改行を足す
if ! grep -qxF "$line" "$CLAUDE_ENV_FILE" 2>/dev/null; then
  {
    if [ -s "$CLAUDE_ENV_FILE" ] && [ -n "$(tail -c 1 "$CLAUDE_ENV_FILE")" ]; then printf '\n'; fi
    printf '%s\n' "$line"
  } >>"$CLAUDE_ENV_FILE" 2>/dev/null || exit 0
fi

names=$(grep -E "$NAME_RE" "$DIR/$repo.names" 2>/dev/null | paste -sd ' ' - | sed 's/ /, /g')
printf '%s\n' \
  "Yonabe repository variables for $repo: environment variables saved for this repository in the Yonabe web UI are loaded before every Bash command in this session." \
  "Saved names: ${names:-none}" \
  "Never print, echo, log, or commit their values." \
  "If the task needs a variable that is not saved, run \`yonabe-env need NAME...\` with the names only (never values), tell the user which names to save in Yonabe, and stop the part of the work that needs them." \
  "Once the user saves them, they are available from the next Bash command in this same session. \`yonabe-env list\` shows the saved names."
exit 0
