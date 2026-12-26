#!/usr/bin/env bash
# Cloudflare 側から見た action のコンテナの状態を1行の JSON で出す。入口の main と専用の台は同じアプリの別の行になり、
# running は動いている台の数（0 から limits.containers まで）である。画面にもアプリにも触らない。
#
# 一覧は実際より遅れる。止めてすぐ起こすと、起動から5分以上たっても前の起動の行しか出なかったことがある。
# 止まったと言えるのは、動いていたときと started_at が同じ行が running から stopped か failed に変わったときだけ。
# running が 0 か、減ったというだけでは足りない。ほかの台の行と取り違えないよう、台ごとに started_at を控える
set -euo pipefail
cd "$(dirname "$0")/.."; . scripts/config.sh
export CLOUDFLARE_ACCOUNT_ID="$ACTION_ACCOUNT"; PATH="$PWD/node_modules/.bin:$PATH"
APP=$(cf containers applications list 2>/dev/null | jq -r --arg n "$ACTION_CONTAINER" '.[]|select(.name==$n).id')
[ -n "$APP" ] || { echo "コンテナのアプリ $ACTION_CONTAINER が見つからない" >&2; exit 1; }
list() { cf containers applications instances list --application-id "$APP" --state "$1" 2>/dev/null | sed '/^result_info/d'; }
jq -nc --arg t "$(date -u +%H:%M:%S)" --argjson a "$(list active)" --argjson b "$(list not-active)" \
  '{t:$t, running:($a|length), instances:[($a+$b)[]|{state:.status.state,started_at,updated_at:.status.updated_at,vcpu:.configuration.vcpu,memory:.configuration.memory,loc:.location.name,image:(.image|split("@sha256:")[1][0:12])}]}'
