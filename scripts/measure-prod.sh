#!/usr/bin/env bash
# 本番の速さを画面の操作で測り、1試行1行の JSON を標準出力に出す。先に scripts/cloud.sh login と key を済ませる
#   starts <回数>            止める→「起動して開く」→t3 の画面が出るまで
#   turns <回数>             新しいスレッドで短いターンを1本ずつ
#   parallel <本数>          起動し直したコンテナで、worktree を分けたスレッドを画面から続けて立て、全部が終わるまで
# 失敗した試行も ok:false で必ず1行出す。待ち時間の上限に届いたものも失敗に数える
set -uo pipefail
cd "$(dirname "$0")/.."; C=scripts/cloud.sh
now() { python3 -c 'import time; print(time.time())'; }
since() { python3 -c "import time; print(round(time.time()-$1, 1))"; }
at() { date -u +%FT%TZ; }
restart() { [ "$($C phase)" = stopped ] || $C stop >/dev/null || return 1; $C start; }
case "${1:?starts か turns か parallel}" in
  starts) for i in $(seq "$2"); do
      if r=$(restart 2>&1); then jq -nc --arg at "$(at)" --argjson i "$i" --argjson r "$r" '{kind:"start",at:$at,i:$i,ok:true}+$r'
      else jq -nc --arg at "$(at)" --argjson i "$i" --arg e "$r" '{kind:"start",at:$at,i:$i,ok:false,error:$e}'; fi; done ;;
  turns) for i in $(seq "$2"); do
      $C new >/dev/null
      if r=$($C turn "Replace the entire content of hello.txt with exactly one line: m-$(date +%s)-$i. Do not touch other files. Do not commit. Reply with only: done" 180 2>&1); then jq -nc --arg at "$(at)" --argjson i "$i" --argjson r "$r" '{kind:"turn",at:$at,i:$i,ok:true}+$r'
      else jq -nc --arg at "$(at)" --argjson i "$i" --arg e "$r" '{kind:"turn",at:$at,i:$i,ok:false,error:$e}'; fi; done ;;
  parallel)
    N="$2"; ST=$(restart) || { jq -nc --argjson n "$N" '{kind:"parallel",n:$n,ok:false,error:"restart"}'; exit 1; }
    sleep 5; B=$($C metrics); T=$(now); sent=()
    for k in $(seq "$N"); do
      $C new worktree || { jq -nc --argjson n "$N" '{kind:"parallel",n:$n,ok:false,error:"new"}'; exit 1; }
      $C send "Do these steps with separate tool calls. 1) Create gen-$k.mjs that prints the first 50 prime numbers, one per line. 2) Run it with node and save the output to out-$k.txt. 3) Create test-$k.mjs that fails unless out-$k.txt has exactly 50 lines, the first is 2 and the last is 229, and prints PASS-$k otherwise. 4) Run it with node. Do not commit. Reply with only the output of step 4."
      sent+=("$(since "$T")")
    done
    max=0; maxc=0; err=0; fin=false
    for _ in $(seq 100); do
      M=$($C metrics 2>/dev/null) && jq -e .turns <<<"$M" >/dev/null 2>&1 || { err=$((err + 1)); sleep 3; continue; }
      a=$(jq .turns.active <<<"$M"); c=$(jq .claudes <<<"$M"); [ "$a" -gt "$max" ] && max=$a; [ "$c" -gt "$maxc" ] && maxc=$c
      d=$(jq --argjson b "$B" '(.turns.completed+.turns.failed)-($b.turns.completed+$b.turns.failed)' <<<"$M")
      [ "$d" -ge "$N" ] && [ "$a" = 0 ] && { fin=true; break; }; sleep 3
    done
    jq -nc --arg at "$(at)" --argjson n "$N" --argjson st "$ST" --argjson b "$B" --argjson m "${M:-null}" --argjson fin "$fin" --argjson s "$(since "$T")" --argjson max "$max" --argjson maxc "$maxc" --argjson err "$err" --arg sent "${sent[*]}" \
      '{kind:"parallel",at:$at,n:$n,ok:($fin and ($m.turns.completed-$b.turns.completed)==$n),completed:($m.turns.completed-$b.turns.completed),failed:($m.turns.failed-$b.turns.failed),allSeconds:$s,sentAt:$sent,maxActive:$max,maxClaudes:$maxc,memPeakMiB:($m.memPeak/1048576|round),oomKill:$m.oomKill,pollErrors:$err,start:$st}' ;;
esac
