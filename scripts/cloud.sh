#!/usr/bin/env bash
# Yonabe を画面から動かす台本。本番でも手元（vite）でも同じ命令で使う。
# API は、ログイン済みのブラウザ（agent-browser）の中の fetch で呼ぶ。Access の Cookie を外へ取り出さない。
#
#   ./scripts/cloud.sh <命令>
#
# 開く先は yonabe.config.json から決まる。手元（vite）を見るときだけ AC_URL で上書きする
#
#   login                   Access に One-time PIN で入る。PIN は scripts/otp.sh が自分の Gmail から読む
#   close                   ブラウザを閉じる（ログインは $AC_PROFILE に残る）
#   open                    画面（/yonabe）を開く。Access のログインが要るときは終了コード3
#   status | metrics        状態、メモリと CPU を JSON で出す
#   key                     環境変数か、$AC_ENV_FILE のファイルの ANTHROPIC_API_KEY を画面の入力欄から保存する（値は出さない）
#   key-delete              保存した Claude の認証を画面から消す
#   claude                  標準入力の値（API キーか setup-token）を画面の入力欄から保存する
#   github [owner]          標準入力の GitHub のトークンを画面の入力欄から保存する（owner を省くと空のまま）
#   github-default <owner>  既定のトークンを選び直す。github-delete <owner> は消す。owner の無いものは * で指す
#   repo <owner/repo>       「repo を開く」から開き、t3 の画面に移るまで待つ
#   start                   「起動して開く」を押し、t3 の画面が出るまでの秒数を出す
#   stop                    「保存して止める」を押し、止まるまで待つ
#   wait <phase> [秒]       その状態になるまで待つ
#   project [パス]          t3 の画面でプロジェクトを足す（既定は ~/work/demo）
#   new [worktree]          新しいスレッドの下書きを開く。プロジェクトが2つ以上あれば AC_PROJECT（既定は demo）を選ぶ
#   send <文>               いま開いているスレッドか下書きに Haiku 5.5 で送る（待たない）
#   turn <文> [待つ秒]      送って、終わるまでの秒数を出す
#   env                     repo の環境変数の一覧の JSON（名前と時刻だけ）
#   env-set <owner/repo> <名前>      標準入力の値を「repo の環境変数」の欄から保存する（値は出さない）
#   env-enter <owner/repo> <名前>    「足りない」の行の「値を入れる」を押し、欄が埋まったのを見てから、標準入力の値を保存する
#   env-delete <owner/repo> <名前>   保存した変数を消す
#   shot <ファイル>         スクリーンショット
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; . "$HERE/config.sh"
URL="${AC_URL:-https://$YONABE_HOST}"
export AC_HOST="${URL#*://}"
SESSION="${AC_SESSION:-$YONABE_NAME-verify}"

# Access のログインを次回も使えるよう、専用のプロファイルに残す。Cookie が入るのでリポジトリの外に置く
export AGENT_BROWSER_PROFILE="${AC_PROFILE:-$HOME/.agent-browser/profiles/$YONABE_NAME-verify}"

ab() { agent-browser --session "$SESSION" "$@"; }
now() { python3 -c 'import time; print(time.time())'; }
since() { python3 -c "import time; print(round(time.time()-$1, 1))"; }
die() { echo "FAIL: $*" >&2; exit 1; }
js() { printf '%s' "$1" | ab eval --stdin; }
# ブラウザの中から API を呼び、本文の JSON を出す
api() { js "fetch('/yonabe/api/$1',{method:'${2:-GET}',cache:'no-store'}).then(r=>r.text())" | jq -r . ; }
phase() { api status | jq -r .phase; }
on_panel() { case "$(ab get url)" in "$URL"/yonabe*) ;; *) ab open "$URL/yonabe" >/dev/null; ab wait 'main:not([data-phase=loading])' >/dev/null ;; esac; }
wait_phase() {
  local i p=""
  for ((i = 0; i < ${2:-180}; i++)); do p=$(phase); [ "$p" = "$1" ] && return 0; sleep 1; done
  die "$1 にならない（いまは $p）"
}
exists() { [ "$(printf 'document.querySelector(%s)?1:0' "$(printf %s "$1" | jq -Rs .)" | ab eval --stdin)" = 1 ]; }
appears() { local i; for ((i = 0; i < $2; i++)); do exists "$1" && return 0; sleep 1; done; return 1; }
try() { # <秒> <find の引数...>
  local i limit="$1"; shift
  for ((i = 0; i < limit; i++)); do ab find "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}

cmd="${1:?命令を渡す}"; shift || true
case "$cmd" in
  login)
    if "$0" open >/dev/null 2>&1; then echo "already logged in"; exit 0; fi
    T=$(( $(date +%s) - 2 ))
    try 10 role textbox fill "${AC_EMAIL:?ログインする email を AC_EMAIL に入れる}" --name "Email" || die "email の欄が無い: $(ab get url | cut -d'?' -f1)"
    try 5 role button click --name "Send login code" || die "送信のボタンが無い"
    # 1通目が来ないことがあったので、来なければ1回だけ送り直す
    PIN=$("$HERE/otp.sh" "$T") || { try 5 role button click --name "Resend" || die "Resend が無い"; PIN=$("$HERE/otp.sh" "$T") || die "PIN のメールが届かない"; }
    try 10 role textbox fill "$PIN" --name "Code" || die "PIN の欄が無い"; unset PIN
    try 5 role button click --name "Verify" || die "確認のボタンが無い"
    # 戻りの移動を途中で切らないよう、アプリの URL になるまで待つ
    for _ in $(seq 30); do case "$(ab get url)" in "$URL"/*) "$0" open; exit 0 ;; esac; sleep 1; done
    die "PIN を入れた後に戻らない: $(ab snapshot -i | head -6)" ;;
  close) ab close ;;
  open)
    ab open "$URL/yonabe" >/dev/null; ab wait 1500 >/dev/null
    case "$(ab get url)" in "$URL"/*) ab wait 'main:not([data-phase=loading])' >/dev/null; echo "ok" ;; *) echo "login required: $(ab get url | cut -d'?' -f1)"; exit 3 ;; esac ;;
  status) api status | jq . ;;
  metrics) api metrics | jq . ;;
  phase) phase ;;
  key) (set -a; [ -z "${AC_ENV_FILE:-}" ] || . "$AC_ENV_FILE"; printf %s "${ANTHROPIC_API_KEY:?環境変数か AC_ENV_FILE で渡す}") | "$0" claude ;;
  claude)
    on_panel; before=$(api status | jq '.key.savedAt // 0')
    # 値は標準入力で受けて標準入力で渡し、コマンド行とログに出さない
    printf 'document.getElementById("key").value=%s; document.getElementById("key-form").requestSubmit(); 1' "$(jq -Rs .)" | ab eval --stdin >/dev/null
    for _ in $(seq 20); do [ "$(api status | jq '.key.savedAt // 0')" != "$before" ] && { api status | jq -c .key; exit 0; }; sleep 1; done
    die "保存できない: $(ab get text '#key-error')" ;;
  github)
    on_panel; before=$(api status | jq -c .github)
    printf 'document.getElementById("gh-owner").value=%s; document.getElementById("gh-token").value=%s; document.getElementById("gh-form").requestSubmit(); 1' "$(printf %s "${1:-}" | jq -Rs .)" "$(jq -Rs 'rtrimstr("\n")')" | ab eval --stdin >/dev/null
    for _ in $(seq 20); do [ "$(api status | jq -c .github)" != "$before" ] && { api status | jq -c .github; exit 0; }; sleep 1; done
    die "保存できない: $(ab get text '#gh-error')" ;;
  github-default | github-delete)
    on_panel; before=$(api status | jq -c .github)
    ab wait "#gh-list li[data-owner=\"$1\"]" >/dev/null
    js "document.querySelector('#gh-list li[data-owner=\"$1\"] button[data-action=${cmd#github-}]').click(); 1" >/dev/null
    for _ in $(seq 20); do [ "$(api status | jq -c .github)" != "$before" ] && { api status | jq -c .github; exit 0; }; sleep 1; done; die "変わらない: $(ab get text '#gh-error')" ;;
  repo)
    on_panel; ab wait '#repo-section:not([hidden])' >/dev/null; T=$(now)
    ab fill '#repo' "$1" >/dev/null; ab click '#repo-open' >/dev/null
    for _ in $(seq 400); do
      case "$(ab get url)" in "$URL"/yonabe*) ;; *) jq -nc --argjson s "$(since "$T")" '{openSeconds:$s}'; exit 0 ;; esac
      e=$(ab get text '#repo-error' 2>/dev/null || true); [ -n "$e" ] && die "$e"; sleep 1
    done; die "開かない" ;;
  key-delete)
    on_panel; ab click '#key-delete' >/dev/null
    for _ in $(seq 20); do [ "$(api status | jq '.key == null')" = true ] && { echo deleted; exit 0; }; sleep 1; done; die "消せない" ;;
  start)
    on_panel; ab wait '#start:not([hidden])' >/dev/null
    T=$(now); ab click '#start' >/dev/null
    for _ in $(seq 400); do
      # t3 の画面が描かれた印: 自分の画面でなく、ボタンが1つ以上ある
      r=$(js "location.pathname.startsWith('/yonabe') ? document.querySelector('main')?.dataset.phase : (document.querySelectorAll('button').length>0 ? 'open' : 'loading')" 2>/dev/null | jq -r . || true)
      [ "$r" = open ] && break
      [ "$r" = stopped ] && [ "$(phase)" = stopped ] && die "起動しない: $(api status | jq -r .lastError)"
      sleep 0.3
    done
    [ "$r" = open ] || die "画面が開かない"
    S=$(since "$T")
    api status | jq -c --argjson s "$S" '{openSeconds:$s, marks}' ;;
  stop) on_panel; ab wait '#stop:not([hidden])' >/dev/null; T=$(now); ab click '#stop' >/dev/null; wait_phase stopped 300; echo "stopped in $(since "$T")s"; api status | jq -c '{reason,backup,lastError}' ;;
  wait) wait_phase "$@" ;;
  project)
    # 初めての画面（/welcome）なら抜けて、~/work/demo をプロジェクトに足す
    ab open "$URL/" >/dev/null; ab wait 3000 >/dev/null
    case "$(ab get url)" in */welcome*) try 20 role button click --name "Start" --exact || die "Start が無い"; ab wait 2000 >/dev/null ;; esac
    try 20 role button click --name "Add project" || die "Add project が無い"
    try 10 role option click --name "Local folder" || die "Local folder が無い"
    try 10 role combobox fill "${1:-~/work/demo}" --name "Enter path" || die "パスの欄が無い"
    ab press Enter >/dev/null; ab wait 2500 >/dev/null; ab get url ;;
  send)
    # いま開いているスレッド（か下書き）に送る。終わりは待たない
    case "$(ab get url)" in "$URL"/yonabe*) die "t3 の画面を開いていない" ;; esac
    if ! ab find role button click --name "Claude Haiku" >/dev/null 2>&1; then
      try 20 role button click --name "Claude Opus" || try 5 role button click --name "Claude Sonnet" || die "モデルの欄が無い"
      try 10 role option click --name "Claude Haiku 5.5" || die "Haiku 5.5 が無い"
    fi
    ab press Escape >/dev/null; ab wait 300 >/dev/null
    try 10 role textbox fill "$1" --name "Message" || die "入力欄が無い"
    ab press Enter >/dev/null ;;
  new)
    # 新しいスレッドの下書きを開く。worktree を渡すと、スレッドごとに別の worktree で動かす
    try 20 role button click --name "New thread" || die "New thread が無い"
    # 起動した直後は、押す前から下書きの URL にいる。URL だけで判断せず、選ぶ画面が出ていれば選ぶ
    picked=0
    for i in $(seq 40); do
      ab find role option click --name "${AC_PROJECT:-demo}" >/dev/null 2>&1 && { picked=1; break; }
      [ "$i" -ge 6 ] && case "$(ab get url)" in */draft/*) [ "$(js "!document.querySelector('[role=listbox]')" | jq -r .)" = true ] && { picked=1; break; } ;; esac
      sleep 0.25
    done
    [ "$picked" = 1 ] || die "プロジェクト ${AC_PROJECT:-demo} を選べない"
    ab wait 800 >/dev/null
    if [ "${1:-}" = worktree ]; then
      try 10 role combobox click --name "Workspace" || die "Workspace の欄が無い"
      try 10 role option click --name "New worktree" || die "New worktree が無い"
    fi ;;
  turn)
    # 送って、動いているターンが無くなるまで待つ。Stop generation が一度出てから消えたら終わり
    "$0" send "$1"; T=$(now); seen=0
    for _ in $(seq $(( ${2:-120} * 3 ))); do
      r=$(js "[...document.querySelectorAll('button')].some(b=>b.ariaLabel==='Stop generation')" | jq -r .)
      [ "$r" = true ] && seen=1
      [ "$r" = false ] && [ "$seen" = 1 ] && break
      sleep 0.3
    done
    [ "$seen" = 1 ] && [ "$r" = false ] || die "ターンが終わらない（seen=$seen）"
    jq -nc --argjson s "$(since "$T")" --arg w "$(js "(document.body.innerText.match(/Worked for[^\\n]*/g)||[]).pop()||''" | jq -r .)" '{turnSeconds:$s, shown:$w}' ;;
  history) # [検索の語] 一覧の JSON。止まっていても読める
    on_panel; api "history?q=$(jq -rn --arg q "${1:-}" '$q|@uri')" | jq . ;;
  open-session) # <threadId> 一覧の行を押し、t3 のそのスレッドの画面に移るまで待つ
    on_panel; ab wait '#history-list li' >/dev/null; T=$(now)
    ab click "#history-list li[data-thread=\"$1\"] button" >/dev/null || die "一覧に $1 がありません"
    for _ in $(seq 200); do
      case "$(ab get url)" in *"$(jq -rn --arg t "$1" '$t|@uri')"*|*"$1"*) jq -nc --argjson s "$(since "$T")" '{openSeconds:$s}'; exit 0 ;; esac
      sleep 1.5
    done
    die "スレッドの画面に移りませんでした" ;;
  env) on_panel; api env | jq . ;;
  env-set | env-enter) # <owner/repo> <名前>。値は標準入力で受けて標準入力で渡す
    on_panel; value=$(jq -Rs 'rtrimstr("\n")')
    js "document.getElementById('env-state').textContent=''; 1" >/dev/null
    if [ "$cmd" = env-enter ]; then
      sel="#env-list li[data-state=need][data-repo=\"$1\"][data-name=\"$2\"]"
      appears "$sel" 90 || die "「足りない」に $1 の $2 が出ない"
      ab click "$sel button[data-action=enter]" >/dev/null
      [ "$(js "document.getElementById('env-repo').value+' '+document.getElementById('env-name').value" | jq -r .)" = "$1 $2" ] || die "欄が埋まらない"
    else
      printf 'document.getElementById("env-repo").value=%s; document.getElementById("env-name").value=%s; 1' "$(printf %s "$1" | jq -Rs .)" "$(printf %s "$2" | jq -Rs .)" | ab eval --stdin >/dev/null
    fi
    printf 'document.getElementById("env-value").value=%s; document.getElementById("env-form").requestSubmit(); 1' "$value" | ab eval --stdin >/dev/null
    for _ in $(seq 30); do
      st=$(js "document.getElementById('env-state').textContent" | jq -r .); [ -n "$st" ] && { jq -nc --arg s "$st" '{saved:$s}'; exit 0; }
      e=$(js "document.getElementById('env-error').hidden?'':document.getElementById('env-error').textContent" | jq -r .); [ -n "$e" ] && die "$e"
      sleep 1
    done; die "保存の結果が出ない" ;;
  env-delete)
    on_panel; sel="#env-list li[data-state=set][data-repo=\"$1\"][data-name=\"$2\"]"
    appears "$sel" 20 || die "一覧に $1 の $2 が無い"
    ab click "$sel button[data-action=delete]" >/dev/null
    for _ in $(seq 20); do exists "$sel" || { echo deleted; exit 0; }; sleep 1; done; die "消えない" ;;
  shot) ab screenshot "$1" >/dev/null; echo "$1" ;;
  *) die "知らない命令: $cmd" ;;
esac
