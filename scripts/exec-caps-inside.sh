#!/bin/sh
# Worker がコンテナで流すコマンドの capability を、会話の側から見る。本番のコンテナには docker exec が無いので、t3 の画面の端末で流す（docs/03 の「Workerのコマンドからcapabilityを外す」）。
#
#   scripts/cloud.sh term "$PWD/scripts/exec-caps-inside.sh" <png> <命令>
#
#   watch [秒]   裏で /proc を見張り、/opt/agent-cloud/ の台本、sandbox-shim、t3 auth session issue が動いたら、capability と no-new-privs と、
#                この端末から environ を開けるかを /tmp/exec-caps-watch.log に書く。setpriv と sh の段は飛ばし、最後に動くプロセスを書く。既定は300秒。すぐ戻る
#   show         見張りの記録を、命令と形ごとに1行にまとめて出す
#   self         この端末の capability と、root の持ち物に書けないこと
#
# 値は読まない。environ は開けるかだけを見て、中身は出さない
LOG=/tmp/exec-caps-watch.log
echo "== $1 $(date -u +%FT%TZ) uid=$(id -u)"
case "$1" in
  watch)
    : > "$LOG"
    nohup node -e '
      const fs = require("fs");
      const until = Date.now() + Number(process.argv[2]) * 1000;
      const seen = new Set();
      const field = (s, k) => (s.match(new RegExp("^" + k + ":\\s*(\\S+)", "m")) || [])[1];
      const tick = () => {
        for (const pid of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
          if (seen.has(pid)) continue;
          let cmd, status;
          try {
            cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
            status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
          } catch { continue; }
          const line = cmd.join(" ");
          const hit = line.match(/\/opt\/agent-cloud\/[\w.-]+(?: \w+)?|sandbox-shim|auth session issue/);
          if (!hit || /node -e/.test(line) || ["setpriv", "sh", "env", "nohup"].includes((cmd[0] || "").split("/").pop())) continue;
          seen.add(pid);
          let environ = "denied";
          try { fs.closeSync(fs.openSync(`/proc/${pid}/environ`, "r")); environ = "opened"; } catch {}
          const row = [hit[0], cmd[0].split("/").pop(), `CapPrm=${field(status, "CapPrm")}`, `CapEff=${field(status, "CapEff")}`, `NoNewPrivs=${field(status, "NoNewPrivs")}`, `uid=${(field(status, "Uid") || "").split(/\s/)[0]}`, `environ=${environ}`];
          fs.appendFileSync(process.argv[1], row.join(" ") + "\n");
        }
        if (Date.now() < until) setTimeout(tick, 5);
      };
      tick();' "$LOG" "${2:-300}" >/dev/null 2>&1 &
    echo "watching ${2:-300}s -> $LOG" ;;
  show)
    [ -s "$LOG" ] || { echo "記録が無い（watch を先に流す）"; exit 0; }
    sort "$LOG" | uniq -c ;;
  self)
    grep -E '^(CapPrm|CapEff|CapAmb|NoNewPrivs)' /proc/self/status
    for f in /etc/claude-code/managed-settings.json /opt/agent-cloud/hooks/guard.mjs /etc/codex/requirements.toml; do
      if [ -w "$f" ]; then echo "writable: $f"; else echo "not writable: $f"; fi
    done ;;
  *) echo "知らない命令: $1" >&2; exit 2 ;;
esac
