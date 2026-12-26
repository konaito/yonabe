# ほかの台本が読み込む。action.config.json から、名前、ホスト名、アカウントを環境変数に出す
_r="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; _y="$_r/action.config.json"
# 製品の名前が Yonabe だったときの設定ファイル（#113、lib/legacy-names.ts）。新しい名前のファイルが無いときだけ読む
[ -f "$_y" ] || [ ! -f "$_r/yonabe.config.json" ] || _y="$_r/yonabe.config.json"
if [ -f "$_y" ]; then
  YONABE_NAME=$(jq -r .name "$_y"); YONABE_ACCOUNT=$(jq -r '.accountId // empty' "$_y"); YONABE_SUBDOMAIN=$(jq -r '.workersSubdomain // empty' "$_y")
  YONABE_CONTAINER=$(jq -r '.names.container // .name' "$_y"); YONABE_DOMAIN=$(jq -r '.domain // empty' "$_y")
  YONABE_HOST="${YONABE_DOMAIN:-$YONABE_NAME.$YONABE_SUBDOMAIN.workers.dev}"
elif [ -n "${AC_URL:-}" ]; then YONABE_NAME=yonabe YONABE_HOST="${AC_URL#*://}"
else echo "yonabe.config.json が無い。先に bun run setup を流す" >&2; exit 1; fi
