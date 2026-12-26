#!/bin/bash
# アカウントにあるものの一覧を出す。導入の前と消した後に取り、diff で残りが無いことを見る。読むだけで、何も変えない
#   使い方: ACTION_ACCOUNT=<アカウント ID> [ZONE=<独自ドメインのゾーン ID>] scripts/inventory.sh > before.txt
# 並行するほかのデプロイでも、void-sandbox-build のタグは増える。出どころはそのデプロイのログで確かめる
set -euo pipefail
cd "$(dirname "$0")/.."
export CLOUDFLARE_ACCOUNT_ID=${ACTION_ACCOUNT:?アカウント ID を渡す}
list() { node_modules/.bin/cf "$@" 2>/dev/null | sed '/^result_info/d'; }
for x in "workers list --per-page 1000" "containers applications list" "zero-trust access applications list" "zero-trust access service-tokens list" "zero-trust access policies list" "durable-objects namespaces list --per-page 1000"; do
  echo "# $x"
  # shellcheck disable=SC2086
  list $x | jq -r '.[] | .id + " " + (.name // "")' | sort
done
echo "# r2"; list r2 buckets list --per-page 1000 | jq -r '.buckets[].name' | sort
echo "# images"; list containers images list | jq -r '.[] | .name as $n | .tags[] | $n + ":" + .' | sort
[ -z "${ZONE:-}" ] || { echo "# dns"; list dns records list --zone "$ZONE" --per-page 1000 | jq -r '.[] | .type + " " + .name' | sort; }
