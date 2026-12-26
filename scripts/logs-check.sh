#!/usr/bin/env bash
# status の記録が Workers Logs にも出ているかを突き合わせ、1行の JSON で出す。読むだけで、画面にもアプリにも触らない。
#   scripts/cloud.sh status | scripts/logs-check.sh [さかのぼる時間（既定は6）]
#
# Workers Logs は遅れて届く。missing は、まだ届いていない行で、書かれなかった証拠にはならない（features/logs.md）
# 終了コードは、全部あれば0、missing があれば4
set -euo pipefail
cd "$(dirname "$0")/.."; . scripts/config.sh
export CLOUDFLARE_ACCOUNT_ID="${ACTION_ACCOUNT:-}"; PATH="$PWD/node_modules/.bin:$PATH"
LIMIT=1000; TO=$(date +%s)000; FROM=$((TO - ${1:-6} * 3600000))
STATUS=$(cat)
jq -e '.log|type=="array"' <<<"$STATUS" >/dev/null || { echo "標準入力が status の JSON でない" >&2; exit 1; }
LOGS=$("${CF:-cf}" o11y telemetry query --body "$(jq -nc --arg s "$ACTION_NAME" --argjson f "$FROM" --argjson t "$TO" --argjson l "$LIMIT" \
  '{queryId:"action-logs-check",timeframe:{from:$f,to:$t},view:"events",limit:$l,parameters:{filters:[{key:"$metadata.service",operation:"eq",type:"string",value:$s},{key:"$metadata.type",operation:"neq",type:"string",value:"cf-worker-event"}]}}')")
jq -e --argjson l "$LIMIT" '.events.events|length<$l' <<<"$LOGS" >/dev/null || { echo "console の行が読めないか、$LIMIT 件を超えた。さかのぼる時間を短くする" >&2; exit 1; }
OUT=$(jq -nc --argjson s "$STATUS" --argjson logs "$LOGS" --argjson f "$FROM" --argjson t "$TO" '
  [$logs.events.events[]|select(.source|type=="object")|{at:.timestamp}+.source] as $lines
  | [$s.log[]|select(.at>=$f and .at<=$t)] as $notes
  | [$notes[]|. as $n|select(any($lines[]; .workspace==$n.event and (.at-$n.at|fabs)<2000)|not)] as $missing
  | {t:($t/1000|todate), status:($notes|length), found:(($notes|length)-($missing|length)),
     missing:[$missing[]|{at:(.at/1000|floor|todate),event}],
     intercept:[$lines[]|select(.egress=="intercept")|{at:(.at/1000|floor|todate),container}]|sort_by(.at)}')
echo "$OUT"
jq -e '.missing==[]' <<<"$OUT" >/dev/null || exit 4
