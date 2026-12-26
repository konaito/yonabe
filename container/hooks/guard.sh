#!/bin/sh
# action の PreToolUse の hook（/etc/claude-code/managed-settings.json が呼ぶ）。中身は guard.mjs
# exit 0 は通す、exit 2 は止める（stderr の1行が claude に届く）。guard.mjs が落ちたときも止める
node /opt/agent-cloud/hooks/guard.mjs
rc=$?
[ "$rc" = 0 ] && exit 0
[ "$rc" = 2 ] && exit 2
echo "action app guard: blocked because the guard failed (exit $rc)" >&2
exit 2
