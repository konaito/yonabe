# Claude Code が動かしたものかを見分ける部品（/opt/agent-cloud/agent-context.sh）。pre-push と gh のラッパーが `.` で読む。
# agent_context を呼ぶと、次の変数が決まる。
#   AGENT         1 なら Claude Code の作業。0 なら本人が t3 の画面のボタンで動かしたもの（t3 のサーバーが git と gh を呼ぶ）
#   AGENT_THREAD  t3 のスレッドの id（T3CODE_THREAD_ID）。分からなければ空
#   AGENT_PID     祖先の claude の pid。祖先に無ければ空
#   RUN_FILE      API から始めた run のスレッドなら /tmp/agent-cloud/runs/<名前>。画面のスレッドなら空
#   RUN_REPO、RUN_BASE、RUN_BRANCH、RUN_ISSUE   run のファイルの値。RUN_REPO は小文字
#
# 見分け方
#   1. 祖先のプロセスに claude があれば Claude Code の作業。スレッドの id は、その claude の /proc/<pid>/environ から読む。
#      コマンドが自分の環境変数を消したり書き換えたりしても（env -u、T3CODE_THREAD_ID=別物）、祖先の environ は変わらない
#   2. 祖先に無くても、環境変数 CLAUDECODE=1 か T3CODE_THREAD_ID があれば Claude Code の作業。id は祖先で取れなかったときだけ環境変数から読む
# パスは固定にし、環境変数で差し替えさせない。テストは docker の中で、同じパスに偽の値を置いて行う（scripts/guard-check.sh）
AGENT_CLOUD_RUNS=/tmp/agent-cloud/runs

# claude の本体か。npm の claude は /usr/local/bin/claude（中身は claude.exe）なので、comm は claude か claude.exe になる。
# Agent SDK が node で cli.js を起こす形も見る。引数の中のパス（git -C …/claude など）には当てないよう、argv[0] と node の argv[1] だけを見る
_ac_is_claude() {
  case "$(cat "/proc/$1/comm" 2>/dev/null)" in claude|claude.exe) return 0 ;; esac
  _ac_args=$(tr '\0' '\n' < "/proc/$1/cmdline" 2>/dev/null | head -n 2) || return 1
  _ac_a0=$(printf '%s\n' "$_ac_args" | sed -n 1p)
  _ac_a1=$(printf '%s\n' "$_ac_args" | sed -n 2p)
  case "${_ac_a0##*/}" in
    claude|claude.exe) return 0 ;;
    node|nodejs|bun)
      case "$_ac_a1" in */claude-code/cli.js|*/claude-agent-sdk/cli.js|*/claude-code/bin/claude*) return 0 ;; esac ;;
  esac
  return 1
}

# /proc/<pid>/stat の4つ目（親の pid）。2つ目の comm に空白や括弧が入っても、最後の ") " の後ろから数える
_ac_ppid() {
  _ac_stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  _ac_stat=${_ac_stat##*) }
  set -- $_ac_stat
  printf '%s' "$2"
}

agent_context() {
  AGENT=0 AGENT_PID="" AGENT_THREAD="" RUN_FILE="" RUN_REPO="" RUN_BASE="" RUN_BRANCH="" RUN_ISSUE=""
  _ac_p=$$ _ac_n=0
  while [ -n "$_ac_p" ] && [ "$_ac_p" -gt 1 ] 2>/dev/null && [ "$_ac_n" -lt 64 ]; do
    if _ac_is_claude "$_ac_p"; then
      AGENT=1
      AGENT_PID=$_ac_p
      AGENT_THREAD=$(tr '\0' '\n' < "/proc/$_ac_p/environ" 2>/dev/null | sed -n 's/^T3CODE_THREAD_ID=//p' | head -n 1)
      break
    fi
    _ac_p=$(_ac_ppid "$_ac_p") || break
    _ac_n=$((_ac_n + 1))
  done
  [ "${CLAUDECODE:-}" = 1 ] && AGENT=1
  if [ -n "${T3CODE_THREAD_ID:-}" ]; then
    AGENT=1
    [ -z "$AGENT_THREAD" ] && AGENT_THREAD=$T3CODE_THREAD_ID
  fi
  [ -n "$AGENT_THREAD" ] || return 0
  # 名前は、[A-Za-z0-9._-] 以外の文字を _ に替えたもの（Durable Object が置く名前と同じ）
  _ac_name=$(printf '%s' "$AGENT_THREAD" | tr -c 'A-Za-z0-9._-' '_')
  case "$_ac_name" in ''|.|..) return 0 ;; esac
  [ -f "$AGENT_CLOUD_RUNS/$_ac_name" ] || return 0
  RUN_FILE="$AGENT_CLOUD_RUNS/$_ac_name"
  RUN_REPO=$(sed -n 's/^repo=//p' "$RUN_FILE" | head -n 1 | tr 'A-Z' 'a-z')
  RUN_BASE=$(sed -n 's/^base=//p' "$RUN_FILE" | head -n 1)
  RUN_BRANCH=$(sed -n 's/^branch=//p' "$RUN_FILE" | head -n 1)
  RUN_ISSUE=$(sed -n 's/^issue=//p' "$RUN_FILE" | head -n 1)
  # repo= の無い壊れたファイルでも run として扱い、どこへも書かせない
  [ -n "$RUN_REPO" ] || RUN_REPO="-"
  return 0
}

# github.com の URL（https、git に @ でつなぐ ssh の2つの形）から、小文字の owner/repo を出す。github.com でなければ空。
# guard.mjs の githubRepoOf と同じ形だけを受ける（h に分けたのは、メールアドレスの検査に当たらないようにするため）
github_repo_of() {
  _ac_u=$1
  _ac_h=github.com
  case "$_ac_u" in
    "https://$_ac_h/"*) _ac_u=${_ac_u#"https://$_ac_h/"} ;;
    "git@$_ac_h:"*) _ac_u=${_ac_u#"git@$_ac_h:"} ;;
    "ssh://git@$_ac_h/"*) _ac_u=${_ac_u#"ssh://git@$_ac_h/"} ;;
    *) return 0 ;;
  esac
  _ac_u=${_ac_u%/}
  _ac_u=${_ac_u%.git}
  case "$_ac_u" in
    */*/*|*[!A-Za-z0-9._/-]*) return 0 ;;
    ?*/?*) printf '%s' "$_ac_u" | tr 'A-Z' 'a-z' ;;
  esac
}
