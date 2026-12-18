#!/bin/sh
# 起動してからコンテナが何に時間を使ったかを、コンテナの中から読む（#3）。本番のコンテナには docker exec が無いので、t3 の画面の端末で流す。
#
#   scripts/cloud.sh start && scripts/cloud.sh new && scripts/cloud.sh term "$PWD/scripts/boot-probe.sh" <png>
#
# 数はどれも、コンテナが起きてからの累計。値と鍵は読まない
cg=/sys/fs/cgroup
echo "probe $(date -u +%FT%TZ) nproc=$(nproc) cpu.max=$(cat $cg/cpu.max 2>/dev/null) up=$(cut -d' ' -f1 /proc/uptime)s"
awk '/^usage_usec|^throttled_usec|^nr_throttled/{printf "%s=%.1f ", $1, ($1=="nr_throttled" ? $2 : $2/1e6)} END{print "(cpu.stat, s)"}' $cg/cpu.stat 2>/dev/null
awk '{for(i=2;i<=NF;i++){split($i,a,"="); if(a[1]=="rbytes")r+=a[2]; if(a[1]=="wbytes")w+=a[2]}} END{printf "io.stat read=%dMiB written=%dMiB\n", r/1048576, w/1048576}' $cg/io.stat 2>/dev/null
for k in cpu io memory; do
  for f in $cg/$k.pressure /proc/pressure/$k; do
    [ -r "$f" ] && { printf '%s ' "$k.pressure"; awk '{for(i=2;i<=NF;i++) if($i ~ /^(avg60|total)=/){split($i,a,"="); printf "%s.%s=%s ", $1, a[1], (a[1]=="total" ? sprintf("%.1fs", a[2]/1e6) : a[2])}} END{print ""}' "$f"; break; }
  done
done
grep -E '^(Dirty|Writeback):' /proc/meminfo | tr -s ' ' | tr '\n' ' '; echo
echo "vm.dirty_ratio=$(cat /proc/sys/vm/dirty_ratio) background=$(cat /proc/sys/vm/dirty_background_ratio) expire=$(cat /proc/sys/vm/dirty_expire_centisecs)cs"
p=$(cat /tmp/agent-cloud/t3.pid 2>/dev/null)
[ -n "$p" ] && ps -o pid=,etimes=,time=,args= --ppid "$p" -p "$p" 2>/dev/null | cut -c1-110
echo "du: $(du -sm ~/.claude/projects ~/.t3/userdata ~/.t3/worktrees 2>/dev/null | awk '{printf "%s=%sMiB ", $2, $1}')"
