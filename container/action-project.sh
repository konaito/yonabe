#!/bin/sh
# No project の会話から対象の repo を選ぶ道具の入口（/usr/local/bin/action-project）。中身は projects.mjs。
# スレッドの id と、claude が ~/.t3/scratch の下で動いているかを、祖先の claude のプロセスから読む（agent-context.sh）。
# API の run のスレッドからは始めさせない。Durable Object も、頼みのスレッドを t3 に聞いて確かめ直す
export LC_ALL=C
. /opt/agent-cloud/agent-context.sh
agent_context
claude_only action-project
ACTION_SCRATCH=0
if [ "$AGENT" = 1 ] && [ -z "$RUN_FILE" ] && [ -n "$AGENT_PID" ]; then
  case "$(readlink "/proc/$AGENT_PID/cwd" 2>/dev/null)" in /home/node/.t3/scratch/?*) ACTION_SCRATCH=1 ;; esac
fi
ACTION_ENTRANCE=1
at_entrance || ACTION_ENTRANCE=0
export ACTION_SCRATCH ACTION_ENTRANCE ACTION_THREAD="$AGENT_THREAD"
unset LC_ALL
exec node /opt/agent-cloud/projects.mjs "$@"
