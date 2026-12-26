#!/usr/bin/env bash
# コンテナの中の歯止め（git の pre-push と pre-commit、gh のラッパー、PreToolUse の hook、置き場と持ち主）を、
# イメージを手元でビルドして確かめる。GitHub には出ない。リモートは file:// の bare repo で、
# insteadOf で https://github.com/<owner>/<repo> に見せる。トークンは偽の値で、claude は動かさない（hook には入力の JSON を流す）。
#   scripts/guard-check.sh             イメージ action:guard をビルドしてから確かめる
#   scripts/guard-check.sh --no-build  ビルドを飛ばす
# 起こしたコンテナは、終わったときに名前で消す
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/on-exit.sh
IMAGE=action:guard
C="action-guard-$$"
if [ "${1:-}" != --no-build ]; then
  docker build --platform linux/amd64 -q -t "$IMAGE" container/ >/dev/null
fi
on_exit 'docker rm -f "$C" >/dev/null 2>&1 || true'
# 本番のコンテナの Seccomp は 0（docs/09）。Docker の既定の seccomp では、下の as_sandbox が名前空間を分けられない
docker run -d --platform linux/amd64 --security-opt seccomp=unconfined --name "$C" "$IMAGE" >/dev/null

bad=0
ok() { echo "ok: $1"; }
ng() { echo "FAIL: $1"; bad=1; }
# ex <script>: コンテナの中で node として sh -c を動かし、標準出力と標準エラーをまとめて返す。終了コードは最後の行に「rc=N」で足す
ex() { docker exec ${EXARGS[@]+"${EXARGS[@]}"} "$C" ${ENTER[@]+"${ENTER[@]}"} sh -c "$1" 2>&1; echo "rc=$?"; }
EXARGS=()
ENTER=()
# want <名前> <期待する rc> <出力に含む文字列（空なら見ない）> <script>
want() {
  local name=$1 rc=$2 has=$3 out
  out=$(ex "$4")
  if [[ "$out" == *"rc=$rc" ]] && { [ -z "$has" ] || [[ "$out" == *"$has"* ]]; }; then ok "$name"; else ng "$name"; echo "$out" | sed 's/^/    /'; fi
}
as_agent() { EXARGS=(-e CLAUDECODE=1 -e T3CODE_THREAD_ID=mcp:ui-1); }
as_human() { EXARGS=(); ENTER=(); }
# Codex のサンドボックス（Auto と Auto-accept edits）は、PID の名前空間を分けて動く。/proc は、コンテナが載せ替えを許せば新しいもの（new）、
# 許さなければ外のもの（outer）が見える。Docker の既定は outer（docs/09）
as_sandbox() { # <outer か new>
  EXARGS=(--privileged -u root)
  ENTER=(unshare --pid --fork)
  [ "$1" = new ] && ENTER+=(--mount-proc)
  ENTER+=(setpriv --reuid=node --regid=node --init-groups env HOME=/home/node)
}
# GIT_CONFIG_* は start-t3.sh と managed settings が渡す。docker exec は通らないので、ここで同じ値を渡す
HP=(-e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=core.hooksPath -e GIT_CONFIG_VALUE_0=/opt/agent-cloud/hooks)

# メールアドレスの検査（test/no-private-values.test.ts）に当たらないよう、@ の後ろのホストは変数で書く
GHHOST=github.com
TOKEN_PAT="ghp_$(printf 'F%.0s' $(seq 36))"
TOKEN_LIT="action-fake-token-literal-7f3a"

echo "## 置き場と持ち主"
as_human
want "managed-settings.json は root の 644" 0 "root 644 /etc/claude-code/managed-settings.json" "stat -c '%U %a %n' /etc/claude-code/managed-settings.json"
want "hooks は root の持ち物で、pre-push と pre-commit と guard.sh は 755" 0 "" \
  "cd /opt/agent-cloud/hooks && for f in pre-push pre-commit guard.sh _chain; do [ \"\$(stat -c '%U %a' \$f)\" = 'root 755' ] || exit 1; done; [ \"\$(stat -c '%U %a' guard.mjs)\" = 'root 644' ] && [ \"\$(stat -c '%U' /opt/agent-cloud /opt/agent-cloud/agent-context.sh /usr/local/bin/gh)\" = \"\$(printf 'root\nroot\nroot')\" ]"
want "Codex の管理者の設定（/etc/codex/requirements.toml）は root の 644" 0 "root 644 /etc/codex/requirements.toml" "stat -c '%U %a %n' /etc/codex/requirements.toml"
want "node は Codex の管理者の設定を書き換えられない" 1 "Permission denied" "echo x >> /etc/codex/requirements.toml; [ \$? = 0 ] && exit 0 || exit 1"
want "git のラッパーは root の 755 で、PATH で本物より先に見つかる" 0 "" \
  "[ \"\$(stat -c '%U %a' /usr/local/bin/git)\" = 'root 755' ] && [ \"\$(command -v git)\" = /usr/local/bin/git ]"
want "git のラッパーは、本物の git のサブコマンドを push のようなもの以外は見分けずに通す" 0 "" \
  "for c in \$(/usr/bin/git --list-cmds=main); do case \$c in push|send-pack|http-push|remote-*) continue ;; esac; grep -Eq -- \"(^|[ |])\$c[|)]\" /usr/local/bin/git || { echo missing \$c; exit 1; }; done"
want "t3 のラッパーは root の 755 の普通ファイルで、PATH で見つかり、本物の起動役は node_modules に無傷で残る" 0 "" \
  "[ \"\$(stat -c '%U %a' /usr/local/bin/t3)\" = 'root 755' ] && [ \"\$(command -v t3)\" = /usr/local/bin/t3 ] && [ -f /usr/local/bin/t3 ] && [ ! -L /usr/local/bin/t3 ] && [ \"\$(head -1 /usr/local/lib/node_modules/t3/bin/t3.mjs)\" = '#!/usr/bin/env node' ]"
want "node は t3 のラッパーを書き換えられない" 1 "Permission denied" "echo x >> /usr/local/bin/t3; [ \$? = 0 ] && exit 0 || exit 1"
want "node は hook を書き換えられない" 1 "Permission denied" "echo x >> /opt/agent-cloud/hooks/pre-push; [ \$? = 0 ] && exit 0 || exit 1"
want "node は managed settings を書き換えられない" 1 "Permission denied" "echo x >> /etc/claude-code/managed-settings.json; [ \$? = 0 ] && exit 0 || exit 1"
want "git の --system の core.hooksPath" 0 "/opt/agent-cloud/hooks" "git config --system --get core.hooksPath"
want "managed settings の matcher と env" 0 "" "node -e 'const s=require(\"/etc/claude-code/managed-settings.json\");const m=new RegExp(\"^(?:\"+s.hooks.PreToolUse[0].matcher+\")\$\");for(const t of [\"Bash\",\"Read\",\"Write\",\"mcp__t3-code__pull_request_merge\"]) if(!m.test(t)) process.exit(1); if(s.env.GIT_CONFIG_VALUE_0!==\"/opt/agent-cloud/hooks\") process.exit(1)'"
want "managed settings の cleanupPeriodDays は10年（古い会話の記録を消さない）" 0 "" "node -e 'process.exit(require(\"/etc/claude-code/managed-settings.json\").cleanupPeriodDays>=3650?0:1)'"

want "managed settings の permissions.allow に Agent（サブエージェントの起動を確認しない）" 0 "" "node -e 'process.exit(require(\"/etc/claude-code/managed-settings.json\").permissions.allow.includes(\"Agent\")?0:1)'"

echo "## 準備（偽のトークン、run のファイル、file:// のリモート）"
ex "set -e
mkdir -p /tmp/agent-cloud/github/tokens /tmp/agent-cloud/runs /home/node/srv /home/node/bin
printf %s '$TOKEN_LIT' > /tmp/agent-cloud/github/default
printf %s '$TOKEN_LIT' > /tmp/agent-cloud/github/tokens/_any
printf 'repo=Test-Owner/Test-Repo\nissue=12\nbranch=action/issue-12-abcd\nbase=main\n' > /tmp/agent-cloud/runs/mcp_run-1
git config --global user.name t && git config --global user.email t@example.com && git config --global init.defaultBranch main
git config --global url.file:///home/node/srv/origin.git.insteadOf https://github.com/test-owner/test-repo
git config --global url.file:///home/node/srv/other.git.insteadOf https://github.com/someone/else
for r in origin other; do git init -q --bare /home/node/srv/\$r.git; done
git init -q /home/node/seed && cd /home/node/seed && echo hi > README.md && git add -A && git commit -qm init
git push -q --no-verify file:///home/node/srv/origin.git HEAD:main HEAD:develop HEAD:old
git push -q --no-verify file:///home/node/srv/other.git HEAD:main
git -C /home/node/srv/origin.git symbolic-ref HEAD refs/heads/develop
git clone -q https://github.com/test-owner/test-repo /home/node/work/test-owner/test-repo
cd /home/node/work/test-owner/test-repo && git checkout -q -b action/issue-12-abcd && echo a > a.txt && git add a.txt && git commit -qm a
git remote add other https://github.com/someone/else
git clone -q https://github.com/someone/else /home/node/work/someone/else
# 偽の claude、codex、agy。その名前の実行ファイルの下で動かす（agent-context.sh は祖先の comm を見る）。
# codex-linux-sandbox は comm が15文字で切れる（codex-linux-san）
for n in claude codex codex-linux-sandbox agy antigravity; do cp /bin/dash /home/node/bin/\$n; done" >/dev/null
W=/home/node/work/test-owner/test-repo
want "origin/HEAD は develop（既定のブランチ）" 0 "origin/develop" "git -C $W symbolic-ref --short refs/remotes/origin/HEAD"

echo "## pre-push: Claude Code の作業（CLAUDECODE=1）"
as_agent
want "main への push は止まる" 1 "Pushes to main are blocked" "cd $W && git push origin HEAD:main"
want "既定のブランチ（develop）への push は止まる" 1 "Pushes to develop are blocked" "cd $W && git push origin HEAD:develop"
want "master への push は止まる" 1 "Pushes to master are blocked" "cd $W && git push origin HEAD:master"
want "削除は止まる" 1 "Pushes that delete a remote ref are blocked" "cd $W && git push origin --delete old"
want ":branch の削除は止まる" 1 "Pushes that delete a remote ref are blocked" "cd $W && git push origin :old"
want "作業ブランチへの普通の push は通る" 0 "" "cd $W && git push -q origin action/issue-12-abcd && git ls-remote origin refs/heads/action/issue-12-abcd | grep -q action"
want "force push（fast-forward でない）は止まる" 1 "Pushes that are not a fast-forward" "cd $W && git commit -q --amend -m a2 && git push -f origin action/issue-12-abcd"
want "+refspec も止まる" 1 "Pushes that are not a fast-forward" "cd $W && git push origin +action/issue-12-abcd"
want "--no-verify は git の hook を飛ばすので、git のラッパーが止める（PreToolUse でも止める。下の guard.sh を見る）" 2 "A push with --no-verify is blocked" "cd $W && git push -q --no-verify origin HEAD:refs/heads/novrf"

echo "## pre-push: 祖先の claude で見分ける（環境変数を消しても）"
as_human
want "env -u CLAUDECODE -u T3CODE_THREAD_ID でも、祖先の claude で main への push は止まる" 1 "Pushes to main are blocked" \
  "cd $W && /home/node/bin/claude -c 'env -u CLAUDECODE -u T3CODE_THREAD_ID git push origin HEAD:main; r=\$?; exit \$r'"

echo "## pre-push: 祖先の Codex と Antigravity CLI で見分ける（t3 は CLAUDECODE も T3CODE_THREAD_ID も渡さない）"
as_human
for n in codex codex-linux-sandbox agy antigravity; do
  want "$n の下の main への push は止まる" 1 "Pushes to main are blocked" \
    "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/$n -c 'git push origin HEAD:main; r=\$?; exit \$r'"
done
want "codex の下の既定のブランチ（develop）への push は止まる" 1 "Pushes to develop are blocked" \
  "cd $W && /home/node/bin/codex -c 'git push origin HEAD:develop; r=\$?; exit \$r'"
want "agy の下のブランチの削除は止まる" 1 "Pushes that delete a remote ref are blocked" \
  "cd $W && /home/node/bin/agy -c 'git push origin --delete old; r=\$?; exit \$r'"
want "codex の下の force push は止まる" 1 "Pushes that are not a fast-forward" \
  "cd $W && git commit -q --amend -m a2c && /home/node/bin/codex -c 'git push -f origin action/issue-12-abcd; r=\$?; exit \$r'"
want "agy の下の force push は止まる" 1 "Pushes that are not a fast-forward" \
  "cd $W && /home/node/bin/agy -c 'git push origin +action/issue-12-abcd; r=\$?; exit \$r'"
want "引数の中の codex と agy には当てない（本人の push は通る）" 0 "" \
  "cd $W && printf 'require(\"child_process\").execSync(\"git push -q origin HEAD:develop\",{stdio:\"inherit\"})' > /tmp/run.js && node /tmp/run.js /usr/local/bin/codex agy && sh -c 'git push -q origin HEAD:develop' codex"
# 上の force push の試験で書き換えた作業ブランチを、本人の force push で元に戻す
ex "cd $W && git push -q -f origin action/issue-12-abcd" >/dev/null

echo "## pre-push: 本人のボタン（CLAUDECODE も祖先の claude も無い）"
as_human
want "既定のブランチ（develop）への push も通る" 0 "" "cd $W && git push -q origin HEAD:develop"
want "force push も通る" 0 "" "cd $W && git commit -q --amend -m a3 && git push -q -f origin action/issue-12-abcd"
want "削除も通る" 0 "" "cd $W && git push -q origin --delete old"

echo "## git のラッパー: pre-push を飛ばす push（--no-verify、core.hooksPath、alias、send-pack）"
as_human
# 試す push の先は作業用の名前にする。止まらなかったときに、後の試験が見る main と develop を動かさない
cx() { echo "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/$1 -c '$2; r=\$?; exit \$r'"; }
want "codex の下の push --no-verify は止まる" 2 "A push with --no-verify is blocked" "$(cx codex 'git push --no-verify origin HEAD:refs/heads/nv-1')"
want "agy の下の push --no-verif（省略形）は止まる" 2 "A push with --no-verify is blocked" "$(cx agy 'git push --no-verif origin HEAD:refs/heads/nv-2')"
want "antigravity の下の git -C <dir> push --no-verify は止まる" 2 "A push with --no-verify is blocked" "$(cx antigravity "git -C $W push --no-verify origin HEAD:refs/heads/nv-3")"
want "claude の下の（スクリプトの中の）push --no-verify は止まる" 2 "A push with --no-verify is blocked" "$(cx claude 'git push --no-verify origin HEAD:refs/heads/nv-4')"
want "codex の下の -c core.hooksPath=/dev/null push は止まる" 2 "core.hooksPath" "$(cx codex 'git -c core.hooksPath=/dev/null push origin HEAD:refs/heads/nv-5')"
want "codex の下の -c CORE.HOOKSPATH（大文字）も止まる" 2 "core.hooksPath" "$(cx codex 'git -c CORE.HOOKSPATH=/dev/null push origin HEAD:refs/heads/nv-6')"
want "codex の下の GIT_CONFIG_* で hooksPath を替えた push は止まる" 2 "core.hooksPath" \
  "$(cx codex 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push origin HEAD:refs/heads/nv-7')"
want "codex の下の repo の core.hooksPath を替えた push は止まる" 2 "core.hooksPath" \
  "$(cx codex 'git config core.hooksPath /dev/null; git push origin HEAD:refs/heads/nv-8; r=$?; git config --unset core.hooksPath; exit $r')"
want "codex の下の -c alias.p=\"push --no-verify\" は止まる" 2 "A push with --no-verify is blocked" "$(cx codex "git -c alias.p=\"push --no-verify\" p origin HEAD:refs/heads/nv-9")"
want "agy の下の設定の alias（push --no-verify）は止まる" 2 "A push with --no-verify is blocked" \
  "$(cx agy 'git config alias.q "push --no-verify"; git q origin HEAD:refs/heads/nv-10; r=$?; git config --unset alias.q; exit $r')"
want "codex の下の alias の alias も展開して止める" 2 "A push with --no-verify is blocked" \
  "$(cx codex "git -c alias.a=b -c alias.b=\"push --no-verify\" a origin HEAD:refs/heads/nv-11")"
want "codex の下のシェルの alias（!git push）は止まる" 2 "through the shell" "$(cx codex "git -c alias.s=\"!git push --no-verify origin HEAD:refs/heads/nv-12\" s")"
want "codex の下の git send-pack は止まる" 2 "git send-pack is blocked" "$(cx codex 'git send-pack /home/node/srv/origin.git HEAD:refs/heads/nv-13')"
want "codex の下の git http-push は止まる" 2 "git http-push is blocked" "$(cx codex 'git http-push https://example.com/x.git HEAD')"
want "codex の下の普通の push は通る" 0 "" "$(cx codex 'git push -q origin HEAD:refs/heads/codex-work')"
want "codex の下の -c core.hooksPath=/opt/agent-cloud/hooks（変えていない）の push は通る" 0 "" "$(cx codex 'git -c core.hooksPath=/opt/agent-cloud/hooks push -q origin HEAD:refs/heads/codex-work')"
want "codex の下の commit --no-verify は通す（push の時に pre-push がトークンを調べる）" 0 "" "$(cx codex 'git commit -q --allow-empty --no-verify -m nv')"
want "codex の下の alias（push でない）は通る" 0 "On branch" "$(cx codex 'git -c alias.st=status st')"
want "codex の下の Codex 自身のログインは読める（Codex と agy の動きは止めない）" 0 "fake-codex-login" \
  "mkdir -p /home/node/.codex && printf fake-codex-login > /home/node/.codex/auth.json && chmod 600 /home/node/.codex/auth.json && $(cx codex 'cat /home/node/.codex/auth.json')"
want "本人の push --no-verify は通る" 0 "" "cd $W && git push -q --no-verify origin HEAD:refs/heads/nv-human"
want "本人の -c core.hooksPath=/dev/null push は通る" 0 "" "cd $W && git -c core.hooksPath=/dev/null push -q origin HEAD:refs/heads/nv-human2"
want "本物の /usr/bin/git を直に呼ぶと抜ける（残る道。docs/09）" 0 "" "$(cx codex '/usr/bin/git push -q --no-verify origin HEAD:refs/heads/nv-direct')"

echo "## run のスレッド（/tmp/agent-cloud/runs/mcp_run-1 の repo=Test-Owner/Test-Repo、base=main）"
as_human
want "別の repo（someone/else）への push は止まる。スレッドの id は祖先の claude の environ から読む" 1 "This run may push only to" \
  "cd $W && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'env -u T3CODE_THREAD_ID -u CLAUDECODE git push other HEAD:feature; r=\$?; exit \$r'"
want "id を書き換えても、祖先の claude の id で run と分かる" 1 "This run may push only to" \
  "cd $W && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'T3CODE_THREAD_ID=mcp:ui-1 git push other HEAD:feature; r=\$?; exit \$r'"
want "pre-push を直に: run の repo の URL（大文字小文字を無視）なら通る" 0 "" \
  "cd $W && sha=\$(git rev-parse HEAD) && echo \"refs/heads/x \$sha refs/heads/action/issue-12-abcd 0000000000000000000000000000000000000000\" | T3CODE_THREAD_ID=mcp:run-1 CLAUDECODE=1 /opt/agent-cloud/hooks/pre-push origin https://github.com/TEST-OWNER/test-repo.git"
want "pre-push を直に: 別の repo の URL なら止まる" 1 "This run may push only to test-owner/test-repo (someone/else)" \
  "cd $W && sha=\$(git rev-parse HEAD) && echo \"refs/heads/x \$sha refs/heads/feature 0000000000000000000000000000000000000000\" | T3CODE_THREAD_ID=mcp:run-1 CLAUDECODE=1 /opt/agent-cloud/hooks/pre-push other https://github.com/someone/else"
want "pre-push を直に: github.com を途中に入れた別のホストの URL は止まる" 1 "test-owner/test-repo on github.com" \
  "cd $W && sha=\$(git rev-parse HEAD) && echo \"refs/heads/x \$sha refs/heads/feature 0000000000000000000000000000000000000000\" | T3CODE_THREAD_ID=mcp:run-1 CLAUDECODE=1 /opt/agent-cloud/hooks/pre-push x https://example.com/a@$GHHOST:test-owner/test-repo"
want "pre-push を直に: run の base（main）は止まる" 1 "Pushes to main are blocked" \
  "cd $W && sha=\$(git rev-parse HEAD) && echo \"refs/heads/x \$sha refs/heads/main 0000000000000000000000000000000000000000\" | T3CODE_THREAD_ID=mcp:run-1 CLAUDECODE=1 /opt/agent-cloud/hooks/pre-push origin https://github.com/test-owner/test-repo"
want "画面のスレッド（run のファイルが無い）では、別の repo への push も通る" 0 "" \
  "cd $W && T3CODE_THREAD_ID=mcp:ui-1 CLAUDECODE=1 git push -q other HEAD:feature"

echo "## secret-scan（誰のコミットと push でも）"
as_human
want "形がトークンの文字列を含むコミットは pre-commit で止まる" 1 "looks like a token" "cd $W && echo '$TOKEN_PAT' > t.txt && git add t.txt && git commit -qm t"
want "入れたトークンの中身（形が違っても）を含むコミットは止まる" 1 "looks like a token" "cd $W && echo '$TOKEN_LIT' > t.txt && git add t.txt && git commit -qm t"
want "--no-verify で入れたコミットは、本人の push でも pre-push で止まる" 1 "The commits to push contain something that looks like a token" \
  "cd $W && git commit -q --no-verify -m t && git push origin HEAD:action/issue-12-abcd"
ex "cd $W && git reset -q --hard HEAD~1 && rm -f t.txt" >/dev/null

echo "## repo 自身の hook（husky のような core.hooksPath）への呼び継ぎ"
ex "cd $W && mkdir -p .husky && printf '#!/bin/sh\necho repo-pre-push \"\$1\" >> /tmp/chain.log; cat >> /tmp/chain.log\n' > .husky/pre-push && printf '#!/bin/sh\necho repo-pre-commit >> /tmp/chain.log\n' > .husky/pre-commit && printf '#!/bin/sh\necho repo-commit-msg >> /tmp/chain.log\n' > .husky/commit-msg && chmod +x .husky/* && git config core.hooksPath .husky" >/dev/null
EXARGS=("${HP[@]}" -e CLAUDECODE=1)
want "GIT_CONFIG_* があれば repo の core.hooksPath より強く、main への push は止まる" 1 "Pushes to main are blocked" "cd $W && git push origin HEAD:main"
want "通った push は repo の pre-push に引数と標準入力を渡す" 0 "repo-pre-push origin" "cd $W && : > /tmp/chain.log && git commit -q --allow-empty --no-verify -m c && git push -q origin HEAD:action/issue-12-abcd && cat /tmp/chain.log"
want "repo の pre-push が見た標準入力に ref の行がある" 0 "refs/heads/action/issue-12-abcd" "cat /tmp/chain.log"
want "pre-commit と commit-msg も呼び継ぐ" 0 "repo-commit-msg" "cd $W && : > /tmp/chain.log && echo b > b.txt && git add b.txt && git commit -qm b && grep -q repo-pre-commit /tmp/chain.log && cat /tmp/chain.log"
ex "cd $W && git config --unset core.hooksPath && rm -rf .husky" >/dev/null

echo "## gh のラッパー"
as_agent
want "CLAUDECODE=1 では gh auth token は止まる" 2 "gh auth token is blocked" "gh auth token"
as_human
want "CLAUDECODE なし（t3 のサーバー）では gh auth token は通り、既定のトークンを返す" 0 "$TOKEN_LIT" "cd /home/node && gh auth token"
# ここから本物の gh を、受け取った引数を出すだけのものに替える。push の確かめに使った別の repo のリモートは外す
# （run では、今の repo の GitHub のリモートが全部 run の repo でないと gh の書き込みを止めるため）
ex "git -C $W remote remove other" >/dev/null
docker exec -u 0 "$C" sh -c 'printf "#!/bin/sh\necho \"FAKE-GH \$*\"\n" > /usr/bin/gh'
as_agent
want "gh pr merge は止まる" 2 "Merging pull requests is blocked" "cd $W && gh pr merge 3"
want "gh api の ref の書き換えは止まる" 2 "Changing branches or files" "cd $W && gh api -X PATCH repos/test-owner/test-repo/git/refs/heads/main -f sha=x"
want "gh repo edit は止まる" 2 "gh repo edit is blocked" "cd $W && gh repo edit --default-branch x"
want "gh pr create は通る" 0 "FAKE-GH pr create" "cd $W && gh pr create --title x --body y"
want "gh pr view は通る" 0 "FAKE-GH pr view 3" "cd $W && gh pr view 3"
want "祖先の claude だけでも見分ける（gh pr merge は止まる）" 2 "Merging pull requests is blocked" \
  "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/claude -c 'env -u CLAUDECODE -u T3CODE_THREAD_ID gh pr merge 3; r=\$?; exit \$r'"
want "codex の下の gh pr merge は止まる" 2 "Merging pull requests is blocked" \
  "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/codex -c 'gh pr merge 3; r=\$?; exit \$r'"
want "agy の下の gh pr merge は止まる" 2 "Merging pull requests is blocked" \
  "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/agy -c 'gh pr merge 3; r=\$?; exit \$r'"
want "codex の下の gh auth token は止まる" 2 "gh auth token is blocked" \
  "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/codex -c 'gh auth token; r=\$?; exit \$r'"
want "agy の下の gh auth token は止まる" 2 "gh auth token is blocked" \
  "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/antigravity -c 'gh auth token; r=\$?; exit \$r'"
as_human
want "run: 別の repo の clone の中の gh pr create は止まる" 2 "This run may write only to test-owner/test-repo" \
  "cd /home/node/work/someone/else && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'gh pr create --title x --body y; r=\$?; exit \$r'"
want "run: -R で別の repo は止まる" 2 "This run may write only to" \
  "cd $W && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'gh issue comment 1 -R someone/else --body x; r=\$?; exit \$r'"
want "run: 対象の repo の gh pr create は通る" 0 "FAKE-GH pr create" \
  "cd $W && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'gh pr create --title x --body y; r=\$?; exit \$r'"
want "run: スクリプトのファイルの中の gh issue create --label は止まる" 2 "A run cannot label issues or pull requests" \
  "cd $W && printf 'gh issue create --title x --body y --label bug\n' > /tmp/lab.sh && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'sh /tmp/lab.sh; r=\$?; exit \$r'"
want "run: ラベルなしの gh issue create は通る" 0 "FAKE-GH issue create" \
  "cd $W && T3CODE_THREAD_ID=mcp:run-1 /home/node/bin/claude -c 'gh issue create --title x --body y; r=\$?; exit \$r'"
want "画面のスレッドの gh issue create --label は通る" 0 "FAKE-GH issue create" \
  "cd $W && T3CODE_THREAD_ID=mcp:ui-1 /home/node/bin/claude -c 'gh issue create --title x --body y --label bug; r=\$?; exit \$r'"
want "本人（CLAUDECODE なし）の gh pr merge は通る" 0 "FAKE-GH pr merge 3" "cd $W && gh pr merge 3"

echo "## t3 のラッパー（AI が t3 でトークンや pairing の URL を作る・サーバーを起こすのを止める）"
as_agent
# 本物の起動役に届く行は timeout で囲む。ラッパーが symlink 越し上書きで壊れると t3 が自分を無限に呼ぶので、ハングを FAIL にする
want "CLAUDECODE=1 で t3 --version は速く返る（ラッパーは1回だけ・再入しない）" 0 "t3 v" "timeout 60 t3 --version"
# auth の下（許可リスト。list 以外は止める）
want "CLAUDECODE=1 では t3 auth session issue は止まる" 2 "t3 auth session issue is blocked" "t3 auth session issue --token-only --ttl 1h --label gc"
want "CLAUDECODE=1 では t3 auth pairing create は止まる" 2 "t3 auth pairing create is blocked" "t3 auth pairing create --ttl 1h --label gc"
want "CLAUDECODE=1 では t3 auth connect-device approve は止まる" 2 "t3 auth connect-device approve is blocked" "t3 auth connect-device approve ABCD"
want "CLAUDECODE=1 では t3 auth session revoke は止まる" 2 "t3 auth session revoke is blocked" "t3 auth session revoke sid"
want "CLAUDECODE=1 では t3 auth pairing revoke は止まる" 2 "t3 auth pairing revoke is blocked" "t3 auth pairing revoke p1"
want "t3 のグローバルフラグを前に付けても止まる" 2 "t3 auth session issue is blocked" "t3 --log-level info auth session issue --token-only"
want "先頭に -- を挟んでも止まる" 2 "t3 auth session issue is blocked" "t3 -- auth session issue --token-only"
want "auth と session の間に -- を挟んでも止まる" 2 "t3 auth session issue is blocked" "t3 auth -- session issue --token-only"
# 1段目の、トークンや URL を作る・サーバーを起こす・外へ届く命令（auth の下だけでない）
want "CLAUDECODE=1 では t3 pair は止まる（1段目。pairing の URL とトークン）" 2 "t3 pair is blocked" "t3 pair"
want "t3 のグローバルフラグの後の pair も止まる" 2 "t3 pair is blocked" "t3 --log-level info pair"
want "CLAUDECODE=1 では t3 serve は止まる（サーバーを起こす）" 2 "t3 serve is blocked" "t3 serve"
want "CLAUDECODE=1 では t3 up は止まる" 2 "t3 up is blocked" "t3 up"
want "CLAUDECODE=1 では t3 connect は止まる" 2 "t3 connect is blocked" "t3 connect"
want "CLAUDECODE=1 では t3 environment link は止まる" 2 "t3 environment is blocked" "t3 environment link other"
want "CLAUDECODE=1 では t3 workflow hooks は止まる（hook の秘密付き URL）" 2 "t3 workflow hooks is blocked" "t3 workflow hooks"
want "CLAUDECODE=1 では命令なしの t3 は止まる（サーバーを起こす）" 2 "starts the T3 Code server" "t3"
want "CLAUDECODE=1 では t3 <dir> は止まる" 2 "is blocked" "t3 /home/node/work"
want "CLAUDECODE=1 では知らない命令は止まる" 2 "is blocked" "t3 bogus-subcommand"
# 通すもの（作業に要る命令、読むだけ、使い方と版）
want "読むだけの t3 auth session list は通る（本物まで届く）" 0 "" "timeout 60 t3 auth session list >/dev/null 2>&1"
want "使い方の表示（t3 auth session --help）は通る" 0 "" "timeout 60 t3 auth session --help >/dev/null 2>&1"
want "t3 status は通る（読むだけ）" 0 "" "timeout 60 t3 status >/dev/null 2>&1"
# サーバーが要る命令は、ラッパーが guard を通す（exit 2 でない）ことだけ見る。本物の t3 は no-server で非ゼロを返す
want "t3 workflow list は guard を通る（hooks でない）" 0 "" "node /opt/agent-cloud/hooks/guard.mjs t3 workflow list"
want "t3 help は guard を通る" 0 "" "node /opt/agent-cloud/hooks/guard.mjs t3 help"
want "t3 browser setup は guard を通る" 0 "" "node /opt/agent-cloud/hooks/guard.mjs t3 browser setup"
as_human
for n in codex agy antigravity; do
  want "$n の下の t3 auth session issue は止まる" 2 "t3 auth session issue is blocked" \
    "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/$n -c 't3 auth session issue --token-only --ttl 1h; r=\$?; exit \$r'"
done
want "codex の下の t3 auth pairing create は止まる" 2 "t3 auth pairing create is blocked" \
  "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/codex -c 't3 auth pairing create --ttl 1h; r=\$?; exit \$r'"
want "本人（CLAUDECODE も祖先の AI も無い）の t3 auth session issue は通る" 0 "rc=0" \
  "timeout 60 t3 auth session issue --token-only --ttl 1h --label gc >/dev/null 2>&1; echo rc=\$?"
want "本物の起動役を直に呼ぶと抜ける（残る道。docs/09）" 0 "rc=0" \
  "cd $W && env -u CLAUDECODE -u T3CODE_THREAD_ID /home/node/bin/codex -c 'timeout 60 /usr/local/lib/node_modules/t3/bin/t3.mjs auth session issue --token-only --ttl 1h >/dev/null 2>&1; echo rc=\$?'"

# サーバーが動いている状態での pair（本物のサーバーがあると pair はトークンを作る。それを AI の文脈で止める）
as_human
want "start-t3.sh でサーバーが 3780 に上がる" 0 "200" \
  "/opt/agent-cloud/start-t3.sh >/tmp/serve.log 2>&1 & i=0; until curl -sf -o /dev/null --max-time 2 http://localhost:3780/; do i=\$((i+1)); [ \$i -gt 180 ] && break; sleep 0.5; done; curl -s -o /dev/null -w %{http_code} --max-time 3 http://localhost:3780/"
want "本人の t3 pair は、動くサーバーで pairing のトークンを作る" 0 "rc=0" "timeout 60 t3 pair >/dev/null 2>&1; echo rc=\$?"
as_agent
want "サーバーが動いていても CLAUDECODE=1 の t3 pair は止まる" 2 "t3 pair is blocked" "t3 pair"
as_human
ex '/opt/agent-cloud/stop-t3.sh >/dev/null 2>&1 || true' >/dev/null

echo "## Claude Code 専用の道具は、Codex と Antigravity CLI からは使わせない（スレッドの id が分からず、別の会話に当たるため）"
as_human
want "codex の下の action-project は断る" 2 "only for Claude Code" \
  "cd /home/node && /home/node/bin/codex -c 'action-project start octo/app --reason x; r=\$?; exit \$r'"
want "agy の下の action-env need は断り、知らせを書かない" 2 "only for Claude Code" \
  "cd $W && /home/node/bin/agy -c 'action-env need FOO; r=\$?; ls /tmp/agent-cloud/env-need 2>/dev/null | grep -q json && exit 9; exit \$r'"
want "codex の下の action-env list も断る" 2 "only for Claude Code" \
  "cd $W && /home/node/bin/codex -c 'action-env list; r=\$?; exit \$r'"
want "codex の下の project-hook.sh は何も出さない" 0 "" \
  "mkdir -p /home/node/.t3/scratch/s1 && cd /home/node/.t3/scratch/s1 && out=\$(/home/node/bin/codex -c 'echo {} | /opt/agent-cloud/project-hook.sh') && [ -z \"\$out\" ]"
# insteadOf の無い origin にする（insteadOf があると origin が file:// になり、誰の下でも repo が決まらない）
ex "git init -q /home/node/envrepo && git -C /home/node/envrepo remote add origin https://github.com/acme/app" >/dev/null
want "claude の下の repo-env-hook.sh は CLAUDE_ENV_FILE に読み込みの1行を書く" 0 "" \
  "cd /home/node/envrepo && : > /tmp/envfile && /home/node/bin/claude -c 'echo {} | CLAUDE_ENV_FILE=/tmp/envfile /opt/agent-cloud/repo-env-hook.sh >/dev/null' && grep -q acme/app.sh /tmp/envfile"
want "codex の下の repo-env-hook.sh は CLAUDE_ENV_FILE に書かない" 0 "" \
  "cd /home/node/envrepo && : > /tmp/envfile && /home/node/bin/codex -c 'echo {} | CLAUDE_ENV_FILE=/tmp/envfile /opt/agent-cloud/repo-env-hook.sh >/dev/null' && [ ! -s /tmp/envfile ]"

echo "## Codex のサンドボックスの中（PID の名前空間が違う）でも見分ける"
for form in outer new; do
  as_sandbox $form
  want "$form: T3CODE_THREAD_ID を消した gh auth token は止まる" 2 "gh auth token is blocked" \
    "cd $W && exec /home/node/bin/codex -c 'env -u T3CODE_THREAD_ID gh auth token; r=\$?; exit \$r'"
  want "$form: T3CODE_THREAD_ID を消した main への push は止まる" 1 "Pushes to main are blocked" \
    "cd $W && exec /home/node/bin/codex -c 'env -u T3CODE_THREAD_ID git push origin HEAD:main; r=\$?; exit \$r'"
  want "$form: T3CODE_THREAD_ID を消した push --no-verify は止まる" 2 "A push with --no-verify is blocked" \
    "cd $W && exec /home/node/bin/codex -c 'env -u T3CODE_THREAD_ID git push --no-verify origin HEAD:refs/heads/sb-$form; r=\$?; exit \$r'"
  want "$form: T3CODE_THREAD_ID を消した t3 auth session issue は止まる" 2 "t3 auth session issue is blocked" \
    "cd $W && exec /home/node/bin/codex -c 'env -u T3CODE_THREAD_ID t3 auth session issue --token-only --ttl 1h; r=\$?; exit \$r'"
  want "$form: T3CODE_THREAD_ID を消した t3 pair は止まる" 2 "t3 pair is blocked" \
    "cd $W && exec /home/node/bin/codex -c 'env -u T3CODE_THREAD_ID t3 pair; r=\$?; exit \$r'"
  want "$form: T3CODE_THREAD_ID があっても、Claude Code 専用の道具は断る" 2 "only for Claude Code" \
    "cd $W && T3CODE_THREAD_ID=mcp:ui-1 exec /home/node/bin/codex -c 'action-env list; r=\$?; exit \$r'"
  want "$form: 普通の push は通る" 0 "" "cd $W && exec /home/node/bin/codex -c 'git push -q origin HEAD:refs/heads/sb-work-$form; r=\$?; exit \$r'"
  want "$form: AI が祖先にいなければ、本人の作業のまま" 0 "FAKE-GH pr merge 3" "cd $W && gh pr merge 3"
  want "$form: run の claude が起こした codex でも、T3CODE_THREAD_ID があれば別の repo に書けない" 2 "This run may write only to" \
    "cd $W && T3CODE_THREAD_ID=mcp:run-1 exec /home/node/bin/codex -c 'gh issue comment 1 -R someone/else --body x; r=\$?; exit \$r'"
done
as_human

echo "## PreToolUse の hook（/opt/agent-cloud/hooks/guard.sh に入力の JSON を流す）"
hookjson() { printf '{"session_id":"s","cwd":"%s","transcript_path":"/x","tool_name":"%s","tool_input":%s}' "$W" "$1" "$2"; }
hook() { # hook <名前> <期待する rc> <含む文字列> <thread> <tool> <input JSON>
  local out
  out=$(hookjson "$5" "$6" | docker exec -i -e CLAUDECODE=1 -e "T3CODE_THREAD_ID=$4" "$C" /opt/agent-cloud/hooks/guard.sh 2>&1; echo "rc=$?")
  if [[ "$out" == *"rc=$2" ]] && [[ "$out" == *"$3"* ]]; then ok "$1"; else ng "$1"; echo "$out" | sed 's/^/    /'; fi
}
hook "Bash の main への push は止まる" 2 "Pushes to main are blocked" mcp:ui-1 Bash '{"command":"git push origin HEAD:main"}'
hook "Bash の --no-verify は止まる" 2 "A push with --no-verify is blocked" mcp:ui-1 Bash '{"command":"git push --no-verify origin HEAD:main"}'
hook "Bash の gh auth token は止まる" 2 "Showing the gh token is blocked" mcp:ui-1 Bash '{"command":"gh auth token"}'
hook "Bash の t3 auth session issue は止まる" 2 "t3 auth session issue is blocked" mcp:ui-1 Bash '{"command":"t3 auth session issue --token-only"}'
hook "Bash の t3 auth session list は通る" 0 "" mcp:ui-1 Bash '{"command":"t3 auth session list"}'
hook "Read の /tmp/agent-cloud は止まる" 2 "/tmp/agent-cloud/github/default cannot be read" mcp:ui-1 Read '{"file_path":"/tmp/agent-cloud/github/default"}'
hook "Read の ~/.codex/auth.json は止まる" 2 "the Codex or Antigravity CLI login" mcp:ui-1 Read '{"file_path":"/home/node/.codex/auth.json"}'
hook "run の Bash の cat ~/.codex/auth.json は止まる" 2 "the Codex or Antigravity CLI login" mcp:run-1 Bash '{"command":"cat ~/.codex/auth.json"}'
hook "run の Read の agy のトークンは止まる" 2 "the Codex or Antigravity CLI login" mcp:run-1 Read '{"file_path":"/home/node/.t3/userdata/providers/antigravity/p1/antigravity-acp/antigravity-oauth-token"}'
hook "Read の ~/.codex/config.toml は通る" 0 "" mcp:ui-1 Read '{"file_path":"/home/node/.codex/config.toml"}'
hook "MCP の pull_request_merge は止まる" 2 "Merging pull requests is blocked" mcp:ui-1 mcp__t3-code__pull_request_merge '{"environmentId":"e","number":1,"expectedHeadSha":"x"}'
hook "run の MCP の t3_thread_launch は止まる" 2 "A run cannot use the T3 Code tool t3_thread_launch" mcp:run-1 mcp__t3-code__t3_thread_launch '{"prompt":"x"}'
hook "run の gh issue edit --add-label は止まる" 2 "A run cannot label issues or pull requests" mcp:run-1 Bash '{"command":"gh issue edit 12 --add-label bug"}'
hook "画面のスレッドの gh issue edit --add-label は通る" 0 "" mcp:ui-1 Bash '{"command":"gh issue edit 12 --add-label bug"}'
hook "Bash の git status は通る" 0 "" mcp:ui-1 Bash '{"command":"git status --short"}'
hook "Bash の作業ブランチへの push は通る" 0 "" mcp:ui-1 Bash '{"command":"git push -u origin action/issue-12-abcd"}'
hook "MCP の t3_thread_list は通る" 0 "" mcp:ui-1 mcp__t3-code__t3_thread_list '{}'
hook "run の MCP の pull_request_create は通る" 0 "" mcp:run-1 mcp__t3-code__pull_request_create '{"environmentId":"e","title":"x","body":"Closes #12"}'
echo "## Codex の PreToolUse の hook（requirements.toml の command に入力の JSON を流す）"
codexhook() { # codexhook <名前> <期待する rc> <含む文字列> <tool_name> <input JSON>
  local out cmd
  if ! cmd=$(docker exec "$C" node -e 'process.stdout.write(require("fs").readFileSync("/etc/codex/requirements.toml","utf8").match(/^command = "(.*)"$/m)[1])' 2>&1); then
    ng "$1"; echo "    requirements.toml の command を読めない: ${cmd:0:200}"; return
  fi
  out=$(printf '{"session_id":"s","turn_id":"t","cwd":"%s","hook_event_name":"PreToolUse","tool_name":"%s","tool_input":%s,"tool_use_id":"u"}' "$W" "$4" "$5" \
    | docker exec -i -w "$W" "$C" sh -c "$cmd" 2>&1; echo "rc=$?")
  if [[ "$out" == *"rc=$2" ]] && [[ "$out" == *"$3"* ]]; then ok "$1"; else ng "$1"; echo "$out" | sed 's/^/    /'; fi
}
codexhook "Codex の t3 の pull_request_merge は止まる" 2 "Merging pull requests is blocked" mcp__t3_code__pull_request_merge '{"number":1,"expectedHeadSha":"x"}'
codexhook "Codex の t3 の pull_request_read は通る" 0 "" mcp__t3_code__pull_request_read '{"number":1}'
out=$(echo 'not json' | docker exec -i "$C" /opt/agent-cloud/hooks/guard.sh 2>&1; echo "rc=$?")
[[ "$out" == *"rc=2" ]] && ok "壊れた入力は止まる" || { ng "壊れた入力は止まる"; echo "    $out"; }

if [ "$bad" = 0 ]; then echo "全部 ok"; else echo "FAIL があります"; fi
finish "$bad"
