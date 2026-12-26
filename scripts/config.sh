# ほかの台本が読み込む。action.config.json から、名前、ホスト名、アカウントを環境変数に出す
_r="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; _y="$_r/action.config.json"
# 製品の名前が Yonabe だったときの設定ファイル（#113、lib/legacy-names.ts）。新しい名前のファイルが無いときだけ読む
[ -f "$_y" ] || [ ! -f "$_r/yonabe.config.json" ] || _y="$_r/yonabe.config.json"
if [ -f "$_y" ]; then
  ACTION_NAME=$(jq -r .name "$_y"); ACTION_ACCOUNT=$(jq -r '.accountId // empty' "$_y"); ACTION_SUBDOMAIN=$(jq -r '.workersSubdomain // empty' "$_y")
  ACTION_CONTAINER=$(jq -r '.names.container // .name' "$_y"); ACTION_DOMAIN=$(jq -r '.domain // empty' "$_y")
  ACTION_HOST="${ACTION_DOMAIN:-$ACTION_NAME.$ACTION_SUBDOMAIN.workers.dev}"
elif [ -n "${AC_URL:-}" ]; then ACTION_NAME=action ACTION_HOST="${AC_URL#*://}"
else echo "action.config.json が無い。先に bun run setup を流す" >&2; exit 1; fi
