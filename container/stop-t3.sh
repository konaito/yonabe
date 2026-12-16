#!/bin/sh
# 退避の前に t3 と、その下の claude を止める。SQLite の WAL が途中の状態で写るのを避ける。20秒で終わらなければ KILL
set -eu
PID_FILE=/tmp/agent-cloud/t3.pid
[ -s "$PID_FILE" ] || exit 0
p=$(cat "$PID_FILE")
kill -TERM "$p" 2>/dev/null || { rm -f "$PID_FILE"; exit 0; }
i=0
while [ $i -lt 40 ] && kill -0 "$p" 2>/dev/null; do sleep 0.5; i=$((i + 1)); done
if kill -0 "$p" 2>/dev/null; then echo "t3 was killed after 20s"; kill -KILL -"$p" 2>/dev/null || true; fi
pkill -KILL -x claude 2>/dev/null || true
rm -f "$PID_FILE"
