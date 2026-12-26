#!/usr/bin/env bash
# action を画面から動かす台本。本番でも手元（vite）でも同じ命令で使う。
# API は、ログイン済みのブラウザ（agent-browser）の中の fetch で呼ぶ。Access の Cookie を外へ取り出さない。
#
#   ./scripts/cloud.sh <命令>
#
# 開く先は action.config.json から決まる。手元（vite）を見るときだけ AC_URL で上書きする
#
#   login                   Access に One-time PIN で入る。PIN は scripts/otp.sh が自分の Gmail から読む
#   close                   ブラウザを閉じる（ログインは $AC_PROFILE に残る）
#   open                    画面（/action）を開く。Access のログインが要るときは終了コード3
#   status | metrics        状態、メモリと CPU を JSON で出す
#   key                     環境変数か、$AC_ENV_FILE のファイルの ANTHROPIC_API_KEY を画面の入力欄から保存する（値は出さない）
#   key-delete              保存した Claude の認証を画面から消す
#   claude                  標準入力の値（API キーか setup-token）を画面の入力欄から保存する
#   github [owner]          標準入力の GitHub のトークンを画面の入力欄から保存する（owner を省くと空のまま）
#   github-default <owner>  既定のトークンを選び直す。github-delete <owner> は消す。owner の無いものは * で指す
#   repo <owner/repo>       「repo を開く」から開き、t3 の画面に移るまで待つ
#   start [待つ秒]          「起動して開く」を押し、t3 の画面が出るまでの秒数を出す。待つのは既定で300秒まで
#                           失敗にするのは、起動の途中で止まったとき、AC_START_GRACE（既定30）秒たっても起動が始まらないとき、待つ秒を過ぎたとき
#   stop                    「保存して止める」を押し、止まるまで待つ
#   wait <phase> [秒]       その状態になるまで待つ
#   project [パス]          t3 の画面でプロジェクトを足す（既定は ~/work/demo）
#   new [worktree]          新しいスレッドの下書きを開く。プロジェクトを選ぶ画面が出れば、名前が AC_PROJECT（既定は demo）とちょうど同じものを選ぶ
#   send <文>               いま開いているスレッドか下書きに Haiku 5.5 で送り、送られたのを見て戻る。ターンの終わりは待たない
#                           Enter が拾われず文が欄に残っていれば1回だけ送り直す。送られたか分からなければ送り直さずに失敗にする
#   turn <文> [待つ秒]      送って、終わるまでの秒数を出す
#   switch <文> [待つ秒]    No project の下書きから送り、対象の会話の画面に「変えた」の行が出るまでの秒数と、つなぎが ready になってから出るまでの秒数を出す
#                           見るのは0.25秒ごとで、ブラウザに聞く時間の分だけ遅れて数える
#   env                     repo の環境変数の一覧の JSON（名前と時刻だけ）
#   env-set <owner/repo> <名前>      標準入力の値を「repo の環境変数」の欄から保存する（値は出さない）
#   env-enter <owner/repo> <名前>    「足りない」の行の「値を入れる」を押し、欄が埋まったのを見てから、標準入力の値を保存する
#   env-delete <owner/repo> <名前>   保存した変数を消す
#   mcp                     外部の MCP のサーバと、呼び出しの記録の JSON。開いている画面は変えない
#   mcp-add <名前> <URL>    標準入力の上流のトークンで「MCP のサーバ」に足し、道具の数を出す。値が API の応答かページに出ていれば失敗にする
#   mcp-delete <名前>       足したサーバを消す
#   term <台本> <png> [引数...]  t3 のスレッドの端末で台本を流し、AC_TERM_WAIT（既定8）秒待って撮る。端末が閉じていれば開く。値の入った台本と引数は渡さない
#                           台本は絶対パスで渡す。相対パスは流した場所から読む。無いか、読めないか、空なら、ブラウザに触らずに失敗にする
#   shot <ファイル>         スクリーンショット
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; . "$HERE/config.sh"
URL="${AC_URL:-https://$ACTION_HOST}"
export AC_HOST="${URL#*://}"
SESSION="${AC_SESSION:-$ACTION_NAME-verify}"

# Access のログインを次回も使えるよう、専用のプロファイルに残す。Cookie が入るのでリポジトリの外に置く
export AGENT_BROWSER_PROFILE="${AC_PROFILE:-$HOME/.agent-browser/profiles/$ACTION_NAME-verify}"

ab() { agent-browser --session "$SESSION" "$@"; }
now() { python3 -c 'import time; print(time.time())'; }
since() { python3 -c "import time; print(round(time.time()-$1, 1))"; }
die() { echo "FAIL: $*" >&2; exit 1; }
js() { printf '%s' "$1" | ab eval --stdin; }
# ブラウザの中から API を呼び、本文の JSON を出す
api() { js "fetch('/action/api/$1',{method:'${2:-GET}',cache:'no-store'}).then(r=>r.text())" | jq -r . ; }
phase() { api status | jq -r .phase; }
why() { local e; e=$(ab get text '#error' 2>/dev/null || true); [ -n "$e" ] || e=$(api status 2>/dev/null | jq -r '.lastError // empty' || true); echo "${e:-理由は出ていない}"; }
on_panel() { local u; u=$(ab get url) || u=""; case "$u" in "$URL"/action*) ;; *) ab open "$URL/action" >/dev/null; ab wait 'main:not([data-phase=loading])' >/dev/null ;; esac; }
wait_phase() {
  local i p=""
  for ((i = 0; i < ${2:-180}; i++)); do p=$(phase) || die "状態が読めない"; [ "$p" = "$1" ] && return 0; sleep 1; done
  die "$1 にならない（いまは ${p}）"
}
present() { printf 'document.querySelector(%s)?1:0' "$(printf %s "$1" | jq -Rs .)" | ab eval --stdin; }
# 消えたのを見る使い方では、読めないことを「無い」と読むと、消していないのに消えたと出す（#69）
exists() { local r; r=$(present "$1") || die "画面が読めない: $1"; [ "$r" = 1 ]; }
appears() { local i r; for ((i = 0; i < $2; i++)); do r=$(present "$1") || r=0; [ "$r" = 1 ] && return 0; sleep 1; done; return 1; }
try() { # <秒> <find の引数...>
  local i limit="$1"; shift
  for ((i = 0; i < limit; i++)); do ab find "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}
composer() { js "(()=>{const c=document.querySelector('[role=textbox][contenteditable=true]');const b=[...document.querySelectorAll('button')];return JSON.stringify({text:c?c.innerText.trim():null,ready:b.some(x=>x.ariaLabel==='Submit message'&&!x.disabled),busy:b.some(x=>x.ariaLabel==='Stop generation'),path:location.pathname})})()" | jq -r .; }
finished() { api metrics 2>/dev/null | jq -r '.turns | select(.completed != null and .failed != null) | "\(.completed) \(.failed)"' 2>/dev/null || true; }
delivery() { # <いまの入力欄の JSON> <Enter の前の入力欄の JSON>。sent、held、unknown のどれか
  local r; r=$(jq -r --argjson b "$2" 'if .text == "" or (.busy and ($b.busy | not)) or .path != $b.path then "sent" elif .text == $b.text then "held" else "unknown" end' <<<"$1" 2>/dev/null || true)
  echo "${r:-unknown}"
}
# 機械が混んでいると、Enter が拾われないことがある（#33）。二重に送らないことを優先し、送り直すのは、入れた文が欄にそのまま残っているときの1回だけにする
send_message() { # <文>。Enter を押した時刻を T に入れる
  local s before i n u
  u=$(ab get url) || die "URL が読めない"
  case "$u" in "$URL"/action*) die "t3 の画面を開いていない" ;; esac
  if ! ab find role button click --name "Claude Haiku" >/dev/null 2>&1; then
    try 20 role button click --name "Claude Opus" || try 5 role button click --name "Claude Sonnet" || die "モデルの欄が無い"
    try 10 role option click --name "Claude Haiku 5.5" || die "Haiku 5.5 が無い"
  fi
  ab press Escape >/dev/null; ab wait 300 >/dev/null
  try 10 role textbox fill "$1" --name "Message" || die "入力欄が無い"
  for ((i = 0; i < 40; i++)); do s=$(composer || true); [ "$(jq -r '.text != "" and .text != null and .ready' <<<"$s" 2>/dev/null)" = true ] && break; sleep 0.25; done
  [ "$(jq -r '.text != "" and .text != null and .ready' <<<"$s" 2>/dev/null)" = true ] || die "入力欄に文が入らない: $s"
  before=$s
  for n in 1 2; do
    T=$(now)
    if [ "$n" = 1 ]; then ab press Enter >/dev/null; else ab find role button click --name "Submit message" --exact >/dev/null 2>&1 || die "送り直すボタンが押せない: $s"; fi
    for ((i = 0; i < 20; i++)); do
      s=$(composer || true)
      case "$(delivery "$s" "$before")" in
        sent) return 0 ;;
        unknown) die "送られたか分からないので、送り直さずに止める: $s" ;;
      esac
      sleep 0.25
    done
  done
  die "2回押しても送られない: $s"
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
    for _ in $(seq 30); do u=$(ab get url) || u=""; case "$u" in "$URL"/*) "$0" open; exit 0 ;; esac; sleep 1; done
    die "PIN を入れた後に戻らない: $(ab snapshot -i | head -6)" ;;
  close) ab close ;;
  open)
    ab open "$URL/action" >/dev/null; ab wait 1500 >/dev/null
    # 終了コード3は「ログインが要る」と読まれる。読めないときに3を返すと、要らないログインに進む
    u=$(ab get url) || die "URL が読めない"
    case "$u" in "$URL"/*) ab wait 'main:not([data-phase=loading])' >/dev/null; echo "ok" ;; *) echo "login required: ${u%%\?*}"; exit 3 ;; esac ;;
  status) api status | jq . ;;
  metrics) api metrics | jq . ;;
  phase) phase ;;
  key)
    # パイプの左で読めなくても、右の claude は空の値で送る。先に読み切ってから渡す。$( ) の中は set -e が切れるので、中で張り直す
    value=$(set -e; set -a; [ -z "${AC_ENV_FILE:-}" ] || . "$AC_ENV_FILE"; printf %s "${ANTHROPIC_API_KEY:?環境変数か AC_ENV_FILE で渡す}")
    printf %s "$value" | "$0" claude ;;
  claude)
    on_panel; before=$(api status | jq '.key.savedAt // 0')
    # 値は標準入力で受けて標準入力で渡し、コマンド行とログに出さない
    printf 'document.getElementById("key").value=%s; document.getElementById("key-form").requestSubmit(); 1' "$(jq -Rs .)" | ab eval --stdin >/dev/null
    for _ in $(seq 20); do after=$(api status | jq '.key.savedAt // 0') || die "保存したかが読めない"; [ "$after" != "$before" ] && { api status | jq -c .key; exit 0; }; sleep 1; done
    die "保存できない: $(ab get text '#key-error')" ;;
  github)
    on_panel; before=$(api status | jq -c .github)
    printf 'document.getElementById("gh-owner").value=%s; document.getElementById("gh-token").value=%s; document.getElementById("gh-form").requestSubmit(); 1' "$(printf %s "${1:-}" | jq -Rs .)" "$(jq -Rs 'rtrimstr("\n")')" | ab eval --stdin >/dev/null
    for _ in $(seq 20); do after=$(api status | jq -c .github) || die "保存したかが読めない"; [ "$after" != "$before" ] && { api status | jq -c .github; exit 0; }; sleep 1; done
    die "保存できない: $(ab get text '#gh-error')" ;;
  github-default | github-delete)
    on_panel; before=$(api status | jq -c .github)
    ab wait "#gh-list li[data-owner=\"$1\"]" >/dev/null
    js "document.querySelector('#gh-list li[data-owner=\"$1\"] button[data-action=${cmd#github-}]').click(); 1" >/dev/null
    for _ in $(seq 20); do after=$(api status | jq -c .github) || die "変わったかが読めない"; [ "$after" != "$before" ] && { api status | jq -c .github; exit 0; }; sleep 1; done; die "変わらない: $(ab get text '#gh-error')" ;;
  repo)
    on_panel; ab wait '#repo-section:not([hidden])' >/dev/null; T=$(now)
    ab fill '#repo' "$1" >/dev/null; ab click '#repo-open' >/dev/null
    for _ in $(seq 400); do
      # start、switch、open-session と同じく、移る途中で読めない回は、まだ移っていないと読んで待ち続ける。
      # ブラウザが閉じていると、get url は起こし直した about:blank を読めた値として返す。action の外の URL も移ったと読まない
      u=$(ab get url) || u=""
      case "$u" in "$URL"/action*) ;; "$URL"/*) jq -nc --argjson s "$(since "$T")" '{openSeconds:$s}'; exit 0 ;; esac
      e=$(ab get text '#repo-error' 2>/dev/null || true); [ -n "$e" ] && die "$e"; sleep 1
    done; die "開かない" ;;
  key-delete)
    on_panel; ab click '#key-delete' >/dev/null
    for _ in $(seq 20); do gone=$(api status | jq '.key == null') || gone=""; [ "$gone" = true ] && { echo deleted; exit 0; }; sleep 1; done; die "消せない" ;;
  start)
    on_panel; ab wait '#start:not([hidden])' >/dev/null
    limit="${1:-300}"; grace="${AC_START_GRACE:-30}"; left=0; r=""; said=""
    T=$(now); ab click '#start' >/dev/null; SECONDS=0
    while [ "$SECONDS" -lt "$limit" ]; do
      # t3 の画面が描かれた印: 自分の画面でなく、ボタンが1つ以上ある
      r=$(js "location.pathname.startsWith('/action') ? document.querySelector('main')?.dataset.phase : (document.querySelectorAll('button').length>0 ? 'open' : 'loading')" 2>/dev/null | jq -r . || true)
      case "$r" in
        open) break ;;
        starting | running | stopping) left=1 ;;
        # 押した直後は、画面も API も stopped のまま。本番でこれを失敗と読み、起動しているのに FAIL を出した（2026-12-16）
        stopped) api_phase=$(phase 2>/dev/null || true); if [ "$api_phase" = stopped ]; then
            [ "$left" = 0 ] || die "起動の途中で止まった: $(why)"
            # 断られた理由の文は、画面の次の読み直し（10秒ごと）で消える
            e=$(ab get text '#error' 2>/dev/null || true); case "$said" in *"$e"*) ;; *) said="$said${said:+ / }$e" ;; esac
            [ "$SECONDS" -lt "$grace" ] || die "押してから${grace}秒たっても起動が始まらない: ${said:-$(why)}"
          fi ;;
      esac
      sleep 0.3
    done
    [ "$r" = open ] || die "${limit}秒待っても t3 の画面が出ない（いまは $(phase 2>/dev/null || true)）: $(why)"
    S=$(since "$T")
    api status | jq -c --argjson s "$S" '{openSeconds:$s, marks}' ;;
  stop) on_panel; ab wait '#stop:not([hidden])' >/dev/null; T=$(now); ab click '#stop' >/dev/null; wait_phase stopped 300; echo "stopped in $(since "$T")s"; api status | jq -c '{reason,backup,lastError}' ;;
  wait) wait_phase "$@" ;;
  project)
    # 初めての画面（/welcome）なら抜けて、~/work/demo をプロジェクトに足す
    ab open "$URL/" >/dev/null; ab wait 3000 >/dev/null
    u=$(ab get url) || u=""
    case "$u" in */welcome*) try 20 role button click --name "Start" --exact || die "Start が無い"; ab wait 2000 >/dev/null ;; esac
    try 20 role combobox click --name "Projects" --exact || die "Projects の欄が無い"
    try 10 role option click --name "Add project" --exact || die "Add project が無い"
    try 10 role option click --name "Local folder" || die "Local folder が無い"
    try 10 role combobox fill "${1:-~/work/demo}" --name "Enter path" || die "パスの欄が無い"
    ab press Enter >/dev/null; ab wait 2500 >/dev/null; ab get url ;;
  send) send_message "$1" ;;
  new)
    # 新しいスレッドの下書きを開く。worktree を渡すと、スレッドごとに別の worktree で動かす
    try 20 role button click --name "New thread" --exact || die "New thread が無い"
    # 起動した直後は、押す前から下書きの URL にいる。URL だけで判断せず、選ぶ画面が出ていれば選ぶ
    # 選択肢の名前は「demo Current · Local · <パス>」の形で、部分一致では demo が demo2 にも当たる。名前の部分がちょうど同じものを押す
    project="${AC_PROJECT:-demo}"; picked=0
    for i in $(seq 40); do
      k=$(js "[...document.querySelectorAll('[role=listbox] [role=option]')].findIndex(o=>[...o.querySelectorAll('span')].find(s=>!s.children.length&&s.textContent.trim())?.textContent.trim()===$(printf %s "$project" | jq -Rs .))" 2>/dev/null | jq -r . 2>/dev/null || true)
      [ "${k:--1}" -ge 0 ] && ab find nth "$k" '[role=listbox] [role=option]' click >/dev/null 2>&1 && { picked=1; break; }
      if [ "$i" -ge 6 ]; then
        u=$(ab get url) || u=""
        case "$u" in */draft/*) none=$(js "!document.querySelector('[role=listbox]')" | jq -r .) || none=""; [ "$none" = true ] && { picked=1; break; } ;; esac
      fi
      sleep 0.25
    done
    [ "$picked" = 1 ] || die "プロジェクト ${project} を選べない"
    ab wait 800 >/dev/null
    if [ "${1:-}" = worktree ]; then
      try 10 role combobox click --name "Workspace" --exact || die "Workspace の欄が無い"
      try 10 role option click --name "New worktree" --exact || die "New worktree が無い"
    fi ;;
  turn)
    # 送って、動いているターンが無くなるまで待つ。Stop generation が一度出てから消えたら終わり
    # 短いターンは Stop generation が出て消えるのを見逃すので、終わったターンの数が増えたことでも終わりと見る
    counts=$(finished); read -r c0 f0 <<<"$counts"; send_message "$1"; seen=0; ended=0
    for i in $(seq $(( ${2:-120} * 3 ))); do
      r=$(js "[...document.querySelectorAll('button')].some(b=>b.ariaLabel==='Stop generation')" | jq -r .)
      [ "$r" = true ] && seen=1
      [ "$r" = false ] && [ "$seen" = 1 ] && break
      if [ "$r" = false ] && [ -n "$c0" ] && [ $((i % 5)) = 0 ]; then
        counts=$(finished); read -r c f <<<"$counts"
        [ -n "$f" ] && [ "$f" -gt "$f0" ] && die "ターンが失敗した（seen=${seen}）"
        [ -n "$c" ] && [ "$c" -gt "$c0" ] && { ended=1; break; }
      fi
      sleep 0.3
    done
    [ "$r" = false ] && { [ "$seen" = 1 ] || [ "$ended" = 1 ]; } || die "ターンが終わらない（seen=${seen}）"
    S=$(since "$T"); shown=$(js "(document.body.innerText.match(/Worked for[^\\n]*/g)||[]).pop()||''" | jq -r .) || die "Worked for の行が読めない"
    jq -nc --argjson s "$S" --arg w "$shown" '{turnSeconds:$s, shown:$w}' ;;
  switch)
    send_message "$1"; src=""
    for ((i = 0; i < 40; i++)); do p=$(js location.pathname 2>/dev/null | jq -r . || true); case "$p" in "" | / | */draft/*) ;; *) src=$p; break ;; esac; sleep 0.25; done
    [ -n "$src" ] || die "送った会話の道が分からない"
    thread=${src##*/}
    seen=""
    for ((i = 0; i < ${2:-300} * 4; i++)); do
      r=$(js "location.pathname!==$(jq -n --arg p "$src" '$p')&&!!document.querySelector('[data-action-part=changed]')" 2>/dev/null | jq -r . 2>/dev/null || true)
      [ "$r" = true ] && { seen=$(now); break; }
      sleep 0.25
    done
    [ -n "$seen" ] || die "対象の会話の画面に移らない"
    api "links?thread=$thread" | jq -c --argjson sent "$T" --argjson seen "$seen" '.link | {state, sendToVisible: (($seen - $sent) * 10 | round / 10), readyToVisible: (if .readyAt then (($seen * 1000 - .readyAt) / 100 | round / 10) else null end), createdToReady: (if .readyAt then ((.readyAt - .createdAt) / 100 | round / 10) else null end)}' ;;
  history) # [検索の語] 一覧の JSON（500件まで）。止まっていても読める
    on_panel; api "history?limit=500&q=$(jq -rn --arg q "${1:-}" '$q|@uri')" | jq . ;;
  open-session) # <threadId> 一覧の行を押し、t3 のそのスレッドの画面に移るまで待つ。main 以外の台の行は、止まった台の画面（docs/10）が t3 を読み込み直すまで待つ
    on_panel; ab wait '#history-list li' >/dev/null; T=$(now)
    ab click "#history-list li[data-thread=\"$1\"] button" >/dev/null || die "一覧に $1 がありません"
    for _ in $(seq 400); do
      u=$(ab get url) || u=""
      case "$u" in *"$(jq -rn --arg t "$1" '$t|@uri')"*|*"$1"*)
        unit=$(js "document.querySelector('main[data-unit-phase]')?.dataset.unitPhase ?? ''" | jq -r .) || unit=loading
        case "$unit" in
          "") jq -nc --argjson s "$(since "$T")" '{openSeconds:$s}'; exit 0 ;;
          waited | stopped | missing) die "会話のコンテナの画面のまま止まりました（${unit}）" ;;
        esac ;;
      esac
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
      filled=$(js "document.getElementById('env-repo').value+' '+document.getElementById('env-name').value" | jq -r .) || filled=""
      [ "$filled" = "$1 $2" ] || die "欄が埋まらない"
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
  mcp) api mcp | jq . ;;
  mcp-add)
    on_panel; value=$(jq -Rs 'rtrimstr("\n")'); [ "$value" != '""' ] || die "標準入力にトークンが無い"
    saved() { api mcp | jq --arg n "$1" '[.servers[]|select(.name==$n)|.savedAt][0] // 0'; }
    before=$(saved "$1")
    printf 'document.getElementById("mcp-name").value=%s; document.getElementById("mcp-url").value=%s; document.getElementById("mcp-token").value=%s; document.getElementById("mcp-form").requestSubmit(); 1' \
      "$(printf %s "$1" | jq -Rs .)" "$(printf %s "$2" | jq -Rs .)" "$value" | ab eval --stdin >/dev/null
    for _ in $(seq 30); do
      after=$(saved "$1") || die "MCP のサーバの一覧が読めない"
      if [ "$after" != "$before" ]; then
        listed=$(api mcp) || die "トークンを探す API の応答が読めない"
        page=$(js 'document.documentElement.outerHTML+[...document.querySelectorAll("input")].map(x=>x.value).join(" ")') || die "トークンを探すページが読めない"
        shown="$listed$page"
        grep -qFf <(jq -r . <<<"$value") <<<"$shown" && die "トークンが API の応答かページに出ている"
        api mcp | jq -c --arg n "$1" '.servers[]|select(.name==$n)|{name,url,runs,tools:(.tools|length),allowed:([.tools[]|select(.allowed)]|length),onlyReadOnlyAllowed:([.tools[]|select(.allowed)]==[.tools[]|select(.readOnly)])}'; exit 0
      fi
      exists '#mcp-error:not([hidden])' && die "$(ab get text '#mcp-error')"; sleep 1
    done; die "保存できない" ;;
  mcp-delete)
    on_panel; sel="#mcp-list li[data-server=\"$1\"]"
    appears "$sel" 20 || die "一覧に $1 が無い"
    ab click "$sel button[data-action=delete]" >/dev/null
    for _ in $(seq 20); do exists "$sel" || { echo deleted; exit 0; }; sleep 1; done; die "消えない: $(ab get text '#mcp-error')" ;;
  term)
    script="$1"; png="$2"; shift 2; input='textarea.t3-ghostty-input'
    [ -f "$script" ] && [ -r "$script" ] || die "台本が無いか読めない: ${script}（相対パスは ${PWD} から読む）"
    body=$(base64 < "$script" | tr -d '\n') || die "台本が読めない: ${script}"
    [ -n "$body" ] || die "台本が空: ${script}"
    u=$(ab get url) || die "URL が読めない"
    case "$u" in "$URL"/action*) die "t3 の画面を開いていない" ;; esac
    ab set viewport 1500 900 >/dev/null
    if ! exists "$input"; then
      try 10 role button click --name "Toggle terminal drawer" || die "端末のボタンが無い。スレッドか下書きを開いてから流す"
      appears "$input" 20 || die "端末が開かない"; sleep 4
    fi
    focused=$(js "(()=>{const t=[...document.querySelectorAll('$input')].pop();t.focus();return document.activeElement===t})()" | jq -r .) || focused=""
    [ "$focused" = true ] || die "端末に入力できない"
    ab keyboard inserttext "clear; f=\$(mktemp); echo $body | base64 -d > \$f; clear; sh \$f$([ $# = 0 ] || printf ' %q' "$@"); rm -f \$f" >/dev/null
    ab press Enter >/dev/null; sleep "${AC_TERM_WAIT:-8}"
    ab screenshot "$png" >/dev/null; echo "$png" ;;
  shot) ab screenshot "$1" >/dev/null; echo "$1" ;;
  *) die "知らない命令: $cmd" ;;
esac
