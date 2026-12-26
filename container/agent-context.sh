# コンテナの中の AI（Claude Code、Codex、Antigravity CLI）が動かしたものかを見分ける部品（/opt/agent-cloud/agent-context.sh）。
# pre-push と、gh と git のラッパーが `.` で読む。
# agent_context を呼ぶと、次の変数が決まる。
#   AGENT         1 ならコンテナの中の AI の作業。0 なら本人が t3 の画面のボタンで動かしたもの（t3 のサーバーが git と gh を呼ぶ）
#   AGENT_KIND    claude、codex、agy のどれか。AGENT=0 なら空。Claude Code 専用の道具は claude のときだけ動く
#   AGENT_THREAD  t3 のスレッドの id（T3CODE_THREAD_ID）。分からなければ空
#   AGENT_PID     祖先の claude の pid。祖先に無ければ空
#   RUN_FILE      API から始めた run のスレッドなら /tmp/agent-cloud/runs/<名前>。画面のスレッドなら空
#   RUN_REPO、RUN_BASE、RUN_BRANCH、RUN_ISSUE   run のファイルの値。RUN_REPO は小文字
#
# 見分け方
#   1. 祖先のプロセスに claude があれば Claude Code の作業。スレッドの id は、その claude の /proc/<pid>/environ から読む。
#      コマンドが自分の環境変数を消したり書き換えたりしても（env -u、T3CODE_THREAD_ID=別物）、祖先の environ は変わらない
#   2. 祖先に claude が無く、codex か agy があれば、その AI の作業。claude の下で codex を動かしたときは、claude の作業として扱う。
#      t3 は Codex のスレッドの id をコマンドの環境変数にだけ渡し、codex の environ には置かない（docs/09）。
#      id はコマンドが書き換えられるので、Claude Code 専用の道具は Codex と agy からは動かさない（claude_only）
#   3. 祖先に無くても、環境変数 CLAUDECODE=1 か T3CODE_THREAD_ID があれば AI の作業。id は祖先で取れなかったときだけ環境変数から読む
# パスは固定にし、環境変数で差し替えさせない。テストは docker の中で、同じパスに偽の値を置いて行う（scripts/guard-check.sh）
AGENT_CLOUD_RUNS=/tmp/agent-cloud/runs

# コンテナの中の AI の本体なら、claude、codex、agy のどれかを出す。
# npm の claude は /usr/local/bin/claude（中身は claude.exe）なので、comm は claude か claude.exe になる。Agent SDK が node で cli.js を起こす形も見る。
# t3 の会話のコマンドの祖先には、本体の codex（comm は codex）と agy（comm は agy）が見える（docs/09）。codex はコマンドを
# codex-linux-sandbox の名前で動かすことがあり、comm は15文字で切れて codex-linux-san になる。agy の実体の名前は antigravity。
# 引数の中のパス（git -C …/claude など）には当てないよう、argv[0] と node の argv[1] だけを見る
_ac_kind() {
  case "$(cat "/proc/$1/comm" 2>/dev/null)" in
    claude|claude.exe) echo claude; return 0 ;;
    codex|codex-linux-san) echo codex; return 0 ;;
    agy|antigravity) echo agy; return 0 ;;
  esac
  _ac_args=$(tr '\0' '\n' 2>/dev/null < "/proc/$1/cmdline" | head -n 2) || return 1
  _ac_a0=$(printf '%s\n' "$_ac_args" | sed -n 1p)
  _ac_a1=$(printf '%s\n' "$_ac_args" | sed -n 2p)
  case "${_ac_a0##*/}" in
    claude|claude.exe) echo claude; return 0 ;;
    codex|codex-linux-sandbox) echo codex; return 0 ;;
    agy|antigravity) echo agy; return 0 ;;
    node|nodejs|bun)
      case "$_ac_a1" in */claude-code/cli.js|*/claude-agent-sdk/cli.js|*/claude-code/bin/claude*) echo claude; return 0 ;; esac ;;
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
  AGENT=0 AGENT_KIND="" AGENT_PID="" AGENT_THREAD="" RUN_FILE="" RUN_REPO="" RUN_BASE="" RUN_BRANCH="" RUN_ISSUE=""
  _ac_n=0 _ac_other=""
  # $$ でなく /proc/self から始める。Codex のサンドボックスの中では、$$ が PID の名前空間の中の番号で、/proc の番号と違うことがある。
  # /proc も新しいときは、サンドボックスの codex が PID 1 になるので、1 も見る（docs/09）
  read -r _ac_p _ac_stat 2>/dev/null < /proc/self/stat || _ac_p=$$
  while [ -n "$_ac_p" ] && [ "$_ac_p" -gt 0 ] 2>/dev/null && [ "$_ac_n" -lt 64 ]; do
    _ac_k=$(_ac_kind "$_ac_p") || _ac_k=""
    if [ "$_ac_k" = claude ]; then
      AGENT=1 AGENT_KIND=claude
      AGENT_PID=$_ac_p
      AGENT_THREAD=$(tr '\0' '\n' 2>/dev/null < "/proc/$_ac_p/environ" | sed -n 's/^T3CODE_THREAD_ID=//p' | head -n 1)
      break
    fi
    [ -n "$_ac_k" ] && [ -z "$_ac_other" ] && _ac_other=$_ac_k
    _ac_p=$(_ac_ppid "$_ac_p") || break
    _ac_n=$((_ac_n + 1))
  done
  if [ -z "$AGENT_KIND" ] && [ -n "$_ac_other" ]; then
    AGENT=1 AGENT_KIND=$_ac_other
  fi
  if [ "${CLAUDECODE:-}" = 1 ]; then
    AGENT=1
    [ -z "$AGENT_KIND" ] && AGENT_KIND=claude
  fi
  if [ -n "${T3CODE_THREAD_ID:-}" ]; then
    AGENT=1
    [ -z "$AGENT_KIND" ] && AGENT_KIND=claude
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

# 入口（main）のコンテナなら 0 で返る。No project の会話から repo を始める頼みは main だけが拾うので、Worker は main 以外の台の t3 に
# ACTION_ENTRANCE=0 を渡す（#71）。祖先の claude の environ から読み、コマンドが自分の環境変数を消しても変わらないようにする。
# 祖先に claude が無ければ、自分の環境変数を見る。agent_context を呼んだ後に使う
at_entrance() {
  if [ -n "$AGENT_PID" ]; then
    _ac_e=$(tr '\0' '\n' 2>/dev/null < "/proc/$AGENT_PID/environ" | sed -n 's/^ACTION_ENTRANCE=//p' | head -n 1)
  else
    _ac_e=${ACTION_ENTRANCE:-}
  fi
  [ "$_ac_e" != 0 ]
}

# 設定のチャットの台（docs/11）なら 0 で返る。Worker が root で置く managed settings の drop-in に、設定のチャットの MCP の名前があるかで見る。
# この名前は画面から登録できず（lib/mcp-servers.ts の RESERVED）、ファイルは会話から書き換えられない
at_settings() {
  grep -q '"action-settings"' /etc/claude-code/managed-settings.d/50-action-mcp.json 2>/dev/null
}

# Claude Code 専用の道具（action-env、action-project）の入口で呼ぶ。Codex と Antigravity CLI のスレッドの id は、
# コマンドが書き換えられる環境変数からしか読めず、別の会話に当たるおそれがあるので断る。agent_context を呼んだ後に使う
claude_only() {
  case "$AGENT_KIND" in
    codex|agy)
      echo "$1: this tool is only for Claude Code conversations in the action app. It does nothing in Codex or Antigravity CLI conversations." >&2
      exit 2 ;;
  esac
}
