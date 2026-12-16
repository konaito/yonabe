#!/usr/bin/env bash
# コンテナの中の保存と復元（container/state.mjs）を、空のコンテナ2つで確かめる。Cloudflare にも Anthropic にも触らない
set -euo pipefail
IMAGE="${1:-agent-cloud:dev}"; A="ac-rt-a-$$"; B="ac-rt-b-$$"; TMP=$(mktemp -d)
trap 'docker rm -f "$A" "$B" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
KEY=$(openssl rand -base64 32)
st() { docker exec -e AGENT_CLOUD_BACKUP_KEY="$2" "$1" node /opt/agent-cloud/state.mjs "${@:3}"; }
up() {
  docker run -d --platform linux/amd64 --name "$1" "$IMAGE" >/dev/null
  docker exec "$1" mkdir -p /tmp/agent-cloud
}
t3() {
  docker exec "$1" /opt/agent-cloud/start-t3.sh
  docker exec "$1" sh -c 'i=0; until curl -sf -o /dev/null http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.5; done' || fail "t3 が起きない"
}
up "$A"; t3 "$A"
TOKEN=$(docker exec "$A" t3 auth session issue --token-only --ttl 1h --label roundtrip | tr -d '\r\n')
docker exec "$A" sh -c 'echo kept > ~/work/demo/kept.txt; mkdir -p ~/.claude; echo secret > ~/.claude/.credentials.json'
# 1) t3 を動かしたままの保存（途中の保存）と、2) t3 を止めてからの保存の両方を、別の空のコンテナに戻す
st "$A" "$KEY" save --live; docker cp -q "$A:/tmp/agent-cloud/save.bin" "$TMP/live.bin"
docker exec "$A" /opt/agent-cloud/stop-t3.sh
st "$A" "$KEY" save; docker cp -q "$A:/tmp/agent-cloud/save.bin" "$TMP/stopped.bin"
put() { chmod 644 "$2"; docker cp -q "$2" "$1:/tmp/agent-cloud/restore.bin"; docker exec -u 0 "$1" chown node /tmp/agent-cloud/restore.bin; }
for kind in live stopped; do
  grep -aq 'kept' "$TMP/$kind.bin" && fail "$kind: 退避が平文"
  up "$B"
  put "$B" "$TMP/$kind.bin"
  st "$B" "$(openssl rand -base64 32)" restore >/dev/null 2>&1 && fail "$kind: 違う鍵で戻せた"
  put "$B" "$TMP/$kind.bin"
  st "$B" "$KEY" restore
  [ "$(docker exec "$B" cat /home/node/work/demo/kept.txt)" = kept ] || fail "$kind: ファイルが戻らない"
  docker exec "$B" test ! -e /home/node/.claude/.credentials.json || fail "$kind: ログインの記録が退避に入っていた"
  t3 "$B"
  # 元のコンテナで発行した t3 のトークンが、戻した DB でも通る = DB が戻っている
  docker exec "$B" curl -sf -H "authorization: Bearer $TOKEN" http://localhost:3780/api/auth/session | grep -q '"authenticated":true' || fail "$kind: t3 の DB が戻っていない"
  docker rm -f "$B" >/dev/null; echo "ok: $kind の保存から復元"
done
