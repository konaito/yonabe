#!/usr/bin/env bash
# 履歴の再開に要る、コンテナの中の2つの前提を、イメージを手元でビルドして本物の claude（Haiku 5.5）で確かめる。
#   1. 古い会話の記録が消えない（managed settings の cleanupPeriodDays）。40日前と400日前の日付の記録を置き、
#      掃除の時刻（~/.claude/.last-cleanup）を3日前にして claude を起こし、掃除が走った後も残ることを見る
#   2. worktree を消しても、t3 がブランチから作り直して同じスレッドを続ける。ローカルのブランチを消し、
#      origin にだけある場合も見る
# Anthropic に課金される（短いターンを4回）。鍵は AC_ENV_FILE（ANTHROPIC_API_KEY を書いたファイル）から、
# t3 を起こす exec の環境変数にだけ渡す。イメージとコンテナの設定には入らない。
#   AC_ENV_FILE=… scripts/history-check.sh [--no-build]
# 起こしたコンテナは、終わったときに名前で消す
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
: "${AC_ENV_FILE:?ANTHROPIC_API_KEY を書いたファイルを AC_ENV_FILE で渡してください}"
IMAGE=yonabe:history
C="yonabe-history-$$"
MODEL=claude-haiku-5-5
if [ "${1:-}" != --no-build ]; then
  docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null
fi
on_exit 'docker rm -f "$C" >/dev/null 2>&1 || true'
docker run -d --platform linux/amd64 --name "$C" "$IMAGE" >/dev/null

bad=0
ok() { echo "ok: $1"; }
ng() { echo "FAIL: $1"; bad=1; }
ex() { docker exec "$C" sh -c "$1"; }
start_t3() {
  ( set -a; . "$AC_ENV_FILE"; set +a; docker exec -e ANTHROPIC_API_KEY "$C" /opt/agent-cloud/start-t3.sh >/dev/null )
  ex 'i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=$((i+1)); [ $i -gt 300 ] && exit 1; sleep 0.5; done'
}
restart_t3() { ex '/opt/agent-cloud/stop-t3.sh >/dev/null'; start_t3; }
# turn <thread> <文>: 送って、終わるまで待つ。状態と最後の返事を1行で返す
turn() {
  printf '%s\n' "$2" | docker exec -i "$C" sh -c 'cat > /tmp/msg.md && t3 thread send "$1" - --json < /tmp/msg.md >/dev/null' sh "$1"
  ex "i=0; while :; do s=\$(t3 thread show '$1' --messages 1 --json); case \"\$s\" in *'\"status\":\"running\"'*|*'\"status\":\"starting\"'*|*'\"status\":\"queued\"'*|*'\"status\":\"preparing\"'*) ;; *) break ;; esac; i=\$((i+1)); [ \$i -gt 120 ] && break; sleep 2; done; printf '%s' \"\$s\" | node -e 'const j=JSON.parse(require(\"fs\").readFileSync(0));console.log(j.thread.status+\" \"+JSON.stringify(j.messages.at(-1)?.text??\"\"))'"
}

echo "## 準備"
want_cleanup=$(ex 'node -p "require(\"/etc/claude-code/managed-settings.json\").cleanupPeriodDays"')
[ "$want_cleanup" -ge 3650 ] && ok "managed settings の cleanupPeriodDays は ${want_cleanup}" || ng "cleanupPeriodDays が ${want_cleanup}"
start_t3
ex 't3 project add /home/node/work/demo >/dev/null'
tid=$(printf 'Remember the codeword PINEAPPLE-42. Create note.txt containing hi and commit it. Reply only: ok\n' |
  docker exec -i "$C" sh -c "cat > /tmp/m1.md && t3 thread start /home/node/work/demo - --worktree main --branch hist/t1 --title 'history check' --provider claudeAgent --model $MODEL --wait --json < /tmp/m1.md" |
  node -e 'const j=JSON.parse(require("fs").readFileSync(0));if(j.status!=="completed"){console.error(JSON.stringify(j));process.exit(1)}console.log(j.threadId)')
ok "スレッドを起こした（${tid}）"
wt=$(ex "t3 thread show '$tid' --json" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0)).thread.worktreePath)')

echo "## 1. 古い会話の記録が残る"
ex 'P=/home/node/.claude/projects; src=$(ls $P/*/*.jsonl | head -n 1)
  for d in 40 400; do mkdir -p $P/-home-node-old-$d; cp "$src" $P/-home-node-old-$d/0000000$d-0000-0000-0000-000000000000.jsonl; touch -d "$d days ago" $P/-home-node-old-$d/*.jsonl; done
  touch -d "3 days ago" /home/node/.claude/.last-cleanup'
before=$(ex 'stat -c %Y /home/node/.claude/.last-cleanup')
restart_t3
r=$(turn "$tid" 'Reply only: ok')
[[ "$r" == completed* ]] && ok "立て直した後のターン（${r}）" || ng "立て直した後のターン: $r"
# 掃除は claude が起きた後に裏で走る。最大90秒待つ
for _ in $(seq 45); do after=$(ex 'stat -c %Y /home/node/.claude/.last-cleanup'); [ "$after" -gt "$before" ] && break; sleep 2; done
[ "$after" -gt "$before" ] && ok "掃除が走った（.last-cleanup が新しくなった）" || ng "掃除が走ったか分からない（.last-cleanup が変わらない）"
for d in 40 400; do
  ex "ls /home/node/.claude/projects/-home-node-old-$d/*.jsonl >/dev/null 2>&1" && ok "${d} 日前の記録が残った" || ng "${d} 日前の記録が消えた"
done

echo "## 2. worktree を消しても続けられる"
ex "git clone -q --bare /home/node/work/demo /home/node/srv.git && cd /home/node/work/demo && git remote add origin /home/node/srv.git && git fetch -q origin"
ex "git -C /home/node/work/demo worktree remove --force '$wt'"
r=$(turn "$tid" 'Run cat note.txt and reply with its content only.')
ex "test -f '$wt/note.txt'" && [[ "$r" == completed*hi* ]] && ok "worktree を消した後に作り直して続けた（${r}）" || ng "worktree を消した後: $r"
ex "git -C /home/node/work/demo worktree remove --force '$wt' && git -C /home/node/work/demo branch -D hist/t1 >/dev/null"
r=$(turn "$tid" 'Run git branch --show-current and reply with its output only.')
[[ "$r" == completed*hist/t1* ]] && ok "ローカルのブランチも消した後、origin から作り直した（${r}）" || ng "ローカルのブランチを消した後: $r"
ex "grep -c 'recreating missing worktree' /tmp/agent-cloud/t3.log" | sed 's/^/    t3 のログの recreating missing worktree: /'
r=$(turn "$tid" 'What codeword did I ask you to remember at the start? Reply with only the codeword, or UNKNOWN.')
[[ "$r" == *PINEAPPLE-42* ]] && ok "前の会話を覚えている（${r}）" || ng "前の会話: $r"

[ "$bad" = 0 ] && echo "全部通った" || { echo "失敗あり"; exit 1; }
finish
