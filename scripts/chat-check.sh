#!/usr/bin/env bash
# t3 の画面に足すスクリプト（client/chat.js）を、本物の t3 の画面で確かめる。t3 の版を上げたときと、client/chat.js を変えたときに流す。
# 口（/action/api/links）の応答はブラウザの中で差し替えるので、対応の控えが無くても流せる。会話は本物を2つ使う。
#
#   AC_URL=… AC_SESSION=… AC_PROFILE=… ./scripts/chat-check.sh <元の会話の道> <対象の会話の道> [画像の置き場]
#
#   元の会話: No project の会話。1往復以上あり、ターンが動いていないこと
#   対象の会話: 最初の文が [Project changed to octo/app](/action/links/l_check) で始まる会話。手元なら `t3 thread start` で起こせる
#   道は、t3 で開いたときの /<環境>/<会話>
#   どちらの会話も、モデルの返事は要らない。鍵の無い導入で送り、失敗の表示が出た会話でも流せる
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; . "$HERE/config.sh"; . "$HERE/on-exit.sh"
SRC="${1:?元の会話の道}"; DST="${2:?対象の会話の道}"; SHOTS="${3:-}"
URL="${AC_URL:-https://$ACTION_HOST}"
export AGENT_BROWSER_PROFILE="${AC_PROFILE:-$HOME/.agent-browser/profiles/$ACTION_NAME-verify}"
ab() { agent-browser --session "${AC_SESSION:-$ACTION_NAME-verify}" "$@" 2>/dev/null; }
js() { printf '%s' "$1" | ab eval --stdin; }
FAILED=0
is() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "NG   $1: $2（期待 $3）"; FAILED=1; fi; }
see() { is "$1" "$(js "$2" | jq -r 'tostring')" "${3-true}"; }
until_js() { local i; for ((i = 0; i < ${2:-40}; i++)); do [ "$(js "!!($1)")" = true ] && return 0; sleep 0.25; done; return 1; }
id_of() { python3 -c 'import sys,urllib.parse as u; print(u.unquote(sys.argv[1].rstrip("/").split("/")[-1]))' "$1"; }
SID=$(id_of "$SRC"); DID=$(id_of "$DST")

link() { # <state> [unit]。lost は、1時間前に起きた対象の会話が失われた形。unit を付けると、対象が台にある形
  jq -nc --arg s "$1" --arg u "${2:-}" --arg sid "$SID" --arg sp "/threads$SRC" --arg did "$DID" --arg dp "/threads$DST" '
    (if $u=="unit" then {unit:true} else {} end)+{id:"l_check",state:(if $s=="lost" then "failed" else $s end),repo:"octo/app",reason:null,source:{threadId:$sid,path:$sp},target:(if $s=="starting" or $s=="failed" then null else {threadId:$did,path:$dp} end),
     createdAt:(if $s=="lost" then (now-3600)*1000 else now*1000 end),readyAt:null,
     error:(if $s=="failed" then {code:"github_not_found",message:"理由 <b>x</b>"} elif $s=="lost" then {code:"link_target_lost",message:"失われた"} else null end)}'
}
PREV='[{"role":"user","text":"続きをやろう <img src=x onerror=document.title=1>"},{"role":"assistant","text":"octo/app と判断しました。**題**が一致しています。\n\n- `bun test` を走らせる\n- [README](https://example.com/) を読む\n\n```sh\nbun test\n```"}]'
AFTER='{"turns":3,"branch":"action/check","pr":{"number":12,"url":"https://github.com/octo/app/pull/12"},"changes":true}'
answer() { ab network unroute "**/action/api/links$1" >/dev/null || true; ab network route "**/action/api/links$1" --body "$2" >/dev/null; }
source_says() { answer "?thread=$(jq -rn --arg t "$SID" '$t|@uri')" "$(jq -nc --argjson l "$(link "$1")" '{link:$l,role:"source"}')"; }
target_says() { answer "?thread=$(jq -rn --arg t "$DID" '$t|@uri')" "$(jq -nc --argjson l "$(link "$1" "${2:-}")" --argjson p "$PREV" --argjson a "$AFTER" '{link:$l,role:"target",previous:$p,after:$a}')"; }
visit() { # 手元の vite では、画面から画面へ開き直すと中継が 502 を返すことがある（差し込みが無くても起きる）ので、3回まで開き直す
  local i; for i in 1 2 3; do
    ab open "$URL$1" >/dev/null; until_js "document.querySelector('[data-timeline-row-id]')||document.body.innerText.startsWith('action: ')" 120 || true
    [ "$(js "!!document.querySelector('[data-timeline-row-id]')")" = true ] && { ab wait 1000 >/dev/null; return 0; }
  done; echo "NG   $1 の画面が出ない"; exit 1
}
REOPENED=0
reached() { # <道> <条件>。読み込み直しで着くのを待つ。手元の vite が中継で失敗したら開き直す。書きかけの文の控えは2分残るので、開き直しても付く
  until_js "$2" 80 && return 0
  [ "$(js "document.body.innerText.startsWith('action: ')")" = true ] || return 0
  echo "注意 読み込み直しの画面を中継が返せなかったので、開き直した"; REOPENED=1; visit "$1"; until_js "$2" 80 || true
}
BOX="document.querySelector('[data-testid=composer-editor]')"
STAMP="window.__mark=1;sessionStorage.setItem('check-len',String(history.length))"
RELOADED="window.__mark===undefined"
SAME_HISTORY="history.length===+sessionStorage.getItem('check-len')"
RAW="[...document.querySelectorAll('[data-user-message-bubble]')].some(b=>/Project changed to/.test(b.textContent)&&b.getBoundingClientRect().height>0)"
AT="(p=>p.endsWith('/'+encodeURIComponent('$DID'))||p.endsWith('/$DID')?'target':p.endsWith('/$SID')?'source':p)(location.pathname)"
BACK='[data-action-part=back]'
clear_box() { js "document.querySelector('[data-testid=composer-editor]').focus();document.execCommand('selectAll');document.execCommand('delete');1" >/dev/null; }
center() { js "document.querySelector('.messages-timeline-scroll').dispatchEvent(new WheelEvent('wheel',{deltaY:-200,bubbles:true}));document.querySelector('[data-action-part=changed]').scrollIntoView({block:'center'});1" >/dev/null; ab wait 700 >/dev/null; }
on_exit 'ab network unroute >/dev/null || true; ab set media light >/dev/null || true; ab set viewport 1280 800 >/dev/null || true'

ab network unroute >/dev/null || true
ab set viewport 1280 800 >/dev/null
[ -z "$SHOTS" ] || mkdir -p "$SHOTS"
answer "" '{"hidden":[]}'; answer "/revert" "$(jq -nc --arg p "/threads$SRC" '{ok:true,path:$p}')"

echo "== 対象の会話"
source_says reverted; target_says ready; visit "$DST"
see "地の文が1つ" "document.querySelectorAll('[data-action-part=changed]').length" 1
see "目印の吹き出しは隠れている" "!($RAW)"
see "前のやり取りが地の文より上にある" "document.querySelectorAll('.action-said').length===2&&[...document.querySelectorAll('.action-said')].every(e=>e.compareDocumentPosition(document.querySelector('[data-action-part=changed]'))&4)"
see "前のやり取りを HTML として読まない" "document.querySelectorAll('.action-link img,.action-link script').length===0&&document.title!=='1'"
see "行が重ならない" "(r=>r.every((x,i)=>!i||r[i-1].bottom-x.top<2))([...document.querySelectorAll('[data-timeline-row-id]')].map(e=>e.getBoundingClientRect()).filter(r=>r.height).sort((a,b)=>a.top-b.top))"
js "(async()=>{const s=document.querySelector('.messages-timeline-scroll');let bad=0;for(let n=0;n<3;n++)for(const d of [-400,400]){let last=-1;while(last!==s.scrollTop){last=s.scrollTop;s.dispatchEvent(new WheelEvent('wheel',{deltaY:d,bubbles:true}));s.scrollTop+=d;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const b=document.querySelectorAll('.action-link');if(b.length>1||[...b].some(e=>getComputedStyle(e).display==='none'))bad++}}window.__bad=bad;return 1})()" >/dev/null
see "上下に3往復しても、地の文が増えも別の行に移りもしない" "window.__bad" 0
center; ab click "$BACK" >/dev/null; ab wait 300 >/dev/null
see "確認が開き、「やめる」にフォーカスがある" "document.querySelector('.action-dialog').open&&document.activeElement.dataset.actionPart==='cancel'"
see "往復の数、ブランチ、PR が出る" "(t=>t.includes('3')&&t.includes('action/check')&&t.includes('PR #12'))(document.querySelector('.action-dialog').innerText)"
see "コミットしていない変更も残るものに出る" "document.querySelector('[data-action-part=kept]').childNodes.length" 6
see "対象が main なら、戻すと開けなくなるという行は出さない" "document.querySelector('[data-action-part=lost]').offsetHeight" 0
ab press x >/dev/null; see "確認の間の文字は入力欄に入らない" "JSON.stringify(document.querySelector('[data-testid=composer-editor]').innerText.trim())" '""'
ab press Escape >/dev/null; ab wait 200 >/dev/null
see "Esc で閉じ、「戻る」にフォーカスが戻る" "!document.querySelector('.action-dialog')&&document.activeElement.dataset.actionPart==='back'"
FULL=$AFTER; AFTER='{"turns":1,"branch":null,"pr":null,"changes":false}'; target_says ready
ab click "$BACK" >/dev/null; ab wait 1000 >/dev/null
see "残るものが無ければ、その行を出さない" "document.querySelector('[data-action-part=kept]').offsetHeight" 0
AFTER=$FULL; target_says ready
ab click '[data-action-part=cancel]' >/dev/null; ab wait 200 >/dev/null
see "やめると何も変わらない" "$AT==='target'&&!document.querySelector('.action-dialog')&&document.querySelectorAll('[data-action-part=changed]').length===1"
target_says ready unit; ab click "$BACK" >/dev/null; ab wait 1000 >/dev/null
see "対象が台にあれば、コミットしていない変更は残るものに入れない" "document.querySelector('[data-action-part=kept]').childNodes.length" 4
see "代わりに、戻すと画面から開けなくなると別の行に出す" "document.querySelector('[data-action-part=lost]').offsetHeight>0"
[ -z "$SHOTS" ] || ab screenshot "$SHOTS/dialog-unit-1280-light.png" >/dev/null
ab press Escape >/dev/null; ab wait 200 >/dev/null; target_says ready
if [ -n "$SHOTS" ]; then
  for scheme in light dark; do for w in 1280 390; do
    ab set media "$scheme" >/dev/null; ab set viewport "$w" $([ "$w" = 390 ] && echo 844 || echo 800) >/dev/null; ab wait 800 >/dev/null; center
    js "document.activeElement.blur();1" >/dev/null; ab wait 300 >/dev/null
    see "地の文が1行で、左右の線が残り、「戻る」を押せる（${w} ${scheme}）" "(n=>{const w=k=>parseFloat(getComputedStyle(n,k).width);const b=n.querySelector('[data-action-part=back]');const r=b.getBoundingClientRect();const h=getComputedStyle(b,'::after');return n.offsetHeight<=32&&w('::before')>=24&&w('::after')>=24&&n.scrollWidth<=n.clientWidth&&parseFloat(h.height)>=44&&parseFloat(h.width)>=44&&document.elementFromPoint(r.left+r.width/2,r.top-6)===b})(document.querySelector('[data-action-part=changed]'))"
    ab screenshot "$SHOTS/changed-$w-$scheme.png" >/dev/null; ab click "$BACK" >/dev/null; ab wait 400 >/dev/null
    ab screenshot "$SHOTS/dialog-$w-$scheme.png" >/dev/null
    see "確認が画面からはみ出さない（${w} ${scheme}）" "(r=>r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight)(document.querySelector('.action-dialog').getBoundingClientRect())"
    ab press Escape >/dev/null; ab wait 200 >/dev/null
  done; done
  ab set media light >/dev/null; ab set viewport 1280 800 >/dev/null; ab wait 500 >/dev/null; center
fi
clear_box; js "document.execCommand('insertText',false,'戻る前の文');$STAMP;sessionStorage.setItem('check-posts','0');const f=window.fetch;window.fetch=(u,i)=>{if(String(u).includes('/links/revert'))sessionStorage.setItem('check-posts',String(+sessionStorage.getItem('check-posts')+1));return f(u,i)};1" >/dev/null
ab click "$BACK" >/dev/null; ab wait 200 >/dev/null; js "const b=document.querySelector('[data-action-part=confirm]');b.click();b.click();1" >/dev/null
reached "$SRC" "$AT==='source'&&$RELOADED&&$BOX?.innerText.trim()==='戻る前の文'"; ab wait 1000 >/dev/null
see "戻すと元の会話を読み込み直し、地の文が消える" "$AT==='source'&&$RELOADED&&!document.querySelector('[data-action-part=changed],.action-dialog')"
[ "$REOPENED" = 1 ] || see "読み込み直しは履歴を増やさない" "$SAME_HISTORY"
see "対象の入力欄の書きかけの文が、元の会話の入力欄に付く" "$BOX.innerText.trim()" 戻る前の文
see "使った控えは消える" "sessionStorage.getItem('action-draft')" null
see "戻した後は入力欄にフォーカスがある" "document.activeElement.dataset.testid" composer-editor
see "続けて押しても、戻す要求は1回" "sessionStorage.getItem('check-posts')" 1
clear_box
# 戻すときは対象の入力欄から文を消さないので、t3 が対象の下書きに残した文を消しておく
visit "$DST"; clear_box; ab wait 1000 >/dev/null

echo "== 元の会話"
source_says starting; visit "$SRC"
see "開いている途中の1行が出る" "!!document.querySelector('[data-action-part=starting]')"
[ -z "$SHOTS" ] || ab screenshot "$SHOTS/starting-1280-light.png" >/dev/null
clear_box; js "document.execCommand('insertText',false,'書きかけ');$STAMP" >/dev/null
source_says ready; reached "$DST" "$AT==='target'&&$RELOADED&&$BOX?.innerText.trim()==='書きかけ'"; ab wait 1500 >/dev/null
see "始まったら、ページを読み込み直して対象の会話へ移る" "$AT==='target'&&$RELOADED&&!!document.querySelector('[data-action-part=changed]')"
[ "$REOPENED" = 1 ] || see "読み込み直しは履歴を増やさない" "$SAME_HISTORY"
see "書きかけの文を持ち越す" "$BOX.innerText.trim()" 書きかけ
see "使った控えは消える" "sessionStorage.getItem('action-draft')" null
[ -z "$SHOTS" ] || ab screenshot "$SHOTS/carried-1280-light.png" >/dev/null
clear_box
source_says reverted; js "sessionStorage.setItem('action-draft',JSON.stringify({to:'$SID',text:'古い控え',at:Date.now()-121000}));1" >/dev/null; visit "$SRC"
see "元の会話の入力欄に、持ち越した文が残らず、2分より古い控えも入らない" "JSON.stringify($BOX.innerText.trim())" '""'
see "使わなかった控えも消える" "sessionStorage.getItem('action-draft')" null
answer "" "$(jq -nc --arg s "$SID" '{hidden:[$s]}')"; visit "$DST"
see "隠す会話は左の一覧に出ない" "(e=>!!e&&getComputedStyle(e).display==='none')(document.querySelector('li[data-thread-item\$=\":$SID\"]'))"
source_says failed; visit "$SRC"
see "開けなかった理由が文字のまま出る" "(e=>!!e&&e.textContent.includes('理由 <b>x</b>'))(document.querySelector('[data-action-part=failed]'))"
see "開いている会話は、隠す一覧にあっても隠さない" "(e=>!!e&&getComputedStyle(e).display!=='none')(document.querySelector('li[data-thread-item\$=\":$SID\"]'))"
[ -z "$SHOTS" ] || ab screenshot "$SHOTS/failed-1280-light.png" >/dev/null
source_says lost; visit "$SRC"
see "対象の会話が失われたら、元の会話に留まり、10分を過ぎても理由だけが出る" "$AT==='source'&&document.querySelector('[data-action-part=failed]')?.textContent==='失われた'"

echo "== 壊れたとき"
answer "" '{"hidden":[]}'; answer "?thread=$(jq -rn --arg t "$DID" '$t|@uri')" '{"link":null,"role":null}'; visit "$DST"
see "控えと合わなければ、目印の吹き出しのまま" "($RAW)&&!document.querySelector('.action-link')"
target_says ready; visit "$DST"; is "例外の前は地の文がある" "$(js "document.querySelectorAll('[data-action-part=changed]').length")" 1
js "window.CSS.escape=()=>{throw new Error('check')};document.querySelector('[data-action-part=changed]').closest('.action-link').remove();document.querySelector('[data-timeline-row-id][data-message-role=user]').dataset.timelineRowId+='x';1" >/dev/null; ab wait 500 >/dev/null
see "途中で例外が出たら、足したものを全部外して吹き出しに戻る" "($RAW)&&!document.querySelector('[data-action-part],.action-link')"
# スクリプトは長くキャッシュされ、通信を塞いでも動く。画面の移動には必ず差し込まれ、画面の fetch には HTML が返らない（lib/relay.ts）。
# 対象の会話を開いたときの答えから、差し込んだタグだけを抜いて書き込み、スクリプトの無い状態を作る
ab network requests --clear >/dev/null; visit "$DST"
OPENED=$(ab network requests --type document --json | jq -r '.data.requests|last|.requestId')
BARE=$(ab network request "$OPENED" --json | jq -c '.data.responseBody|[splits("<script type=\"module\" src=\"/action/chat\\.js[^\"]*\"></script>")]|if length==2 then add else error("差し込んだタグが1つでない") end') || { echo "NG   対象の会話の HTML から、差し込んだタグを抜けない"; exit 1; }
for i in 1 2 3; do
  ab open "$URL/action" >/dev/null
  js "history.replaceState(null,'','$DST');document.open();document.write($BARE);document.close();1" >/dev/null || true
  until_js "document.querySelector('[data-timeline-row-id]')" 60 && break
done
ab wait 1000 >/dev/null
see "スクリプトの無い画面で、会話の行が出ている" "!!document.querySelector('[data-timeline-row-id]')&&![...document.scripts].some(s=>s.src.includes('/action/chat.js'))"
see "スクリプトが無ければ、目印の吹き出しのまま" "($RAW)&&!document.querySelector('[data-action-part]')"
js "document.querySelector('[data-message-role=user] button[aria-expanded=false]')?.click();1" >/dev/null; ab wait 500 >/dev/null
see "吹き出しを開くと、戻る画面へのリンクがある" "document.querySelector('[data-user-message-bubble] a[href^=\"/action/links/\"]')?.getAttribute('href')" /action/links/l_check
[ -z "$SHOTS" ] || { js "document.querySelector('[data-user-message-bubble] a[href^=\"/action/links/\"]').scrollIntoView({block:'center'});1" >/dev/null; ab wait 700 >/dev/null; ab screenshot "$SHOTS/no-script-1280-light.png" >/dev/null; }
[ "$FAILED" = 0 ] && echo "全部通った" || { echo "通らないものがある"; exit 1; }
finish
