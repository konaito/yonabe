// container/hooks/guard.mjs（Claude Code の PreToolUse の hook と、gh のラッパーの検査）を手元の node で動かす。
// コンテナの中の git の hook と gh のラッパーは scripts/guard-check.sh が docker で確かめる。
// 前提: cwd の repo はリモート https://github.com/test-owner/test-repo、既定のブランチ（origin/HEAD）は develop、
// 作業ブランチは action/issue-12-abcd、alias.pp=push がある。run のスレッドは mcp:run-1、画面のスレッドは mcp:ui-1
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GUARD = new URL("../container/hooks/guard.mjs", import.meta.url).pathname;
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
// 偽のトークン。形だけ本物に合わせる
const FAKE_GH = "gh" + "p_" + "Q".repeat(36);
const UI = "mcp:ui-1";
const RUN = "mcp:run-1";
const REPO = "test-owner/test-repo";
let root = "";
let task = "";
let other = "";

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "action-guard-"));
  mkdirSync(join(root, "home"));
  mkdirSync(join(root, "runs"));
  // run のファイル。名前は T3CODE_THREAD_ID の : を _ に替えたもの
  writeFileSync(join(root, "runs", "mcp_run-1"), `repo=Test-Owner/Test-Repo\nissue=12\nbranch=action/issue-12-abcd\nbase=release\n`);
  task = join(root, "task");
  git(root, "init", "-q", "-b", "action/issue-12-abcd", task);
  writeFileSync(join(task, "README.md"), "hi\n");
  git(task, "add", "-A");
  git(task, "commit", "-qm", "init");
  git(task, "remote", "add", "origin", `https://github.com/${REPO}.git`);
  git(task, "update-ref", "refs/remotes/origin/develop", "HEAD");
  git(task, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
  git(task, "config", "alias.pp", "push");
  writeFileSync(join(task, "leak.md"), `token ${FAKE_GH}\n`);
  writeFileSync(join(task, "body.md"), "Closes #12\n\n- bun test: 8 pass\n");
  writeFileSync(join(task, "labels.json"), JSON.stringify({ title: "x", labels: ["bug"] }));
  writeFileSync(join(task, "issue.json"), JSON.stringify({ title: "x", body: "labels" }));
  // 別の repo の clone
  other = join(root, "other");
  git(root, "init", "-q", "-b", "work", other);
  git(other, "remote", "add", "origin", "git" + "@github.com:someone/else.git");
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Case = { cmd?: string; tool?: string; input?: Record<string, unknown>; cwd?: string };
const bash = (cmd: string, cwd?: string): Case => ({ cmd, cwd });
const mcp = (name: string, input: Record<string, unknown> = {}): Case => ({ tool: `mcp__t3-code__${name}`, input: { environmentId: "e1", ...input } });
const file = (tool: string, input: Record<string, unknown>): Case => ({ tool, input });

function hook(c: Case, thread = UI) {
  const input = { session_id: "s", cwd: c.cwd ?? task, transcript_path: "/x", tool_name: c.tool ?? "Bash", tool_input: c.input ?? { command: c.cmd } };
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1", AGENT_CLOUD_GUARD_ROOT: root, CLAUDECODE: "1", T3CODE_THREAD_ID: thread };
  const r = Bun.spawnSync(["node", GUARD], { stdin: new TextEncoder().encode(JSON.stringify(input)), env });
  return { code: r.exitCode, err: r.stderr.toString() };
}
function ghMode(args: string[], opts: { runRepo?: string; cwd?: string; ghRepo?: string } = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1", AGENT_CLOUD_GH_RUN_REPO: opts.runRepo ?? "" };
  if (opts.ghRepo) env.GH_REPO = opts.ghRepo;
  const r = Bun.spawnSync(["node", GUARD, "gh", ...args], { cwd: opts.cwd ?? task, env });
  return { code: r.exitCode, err: r.stderr.toString() };
}

// Claude Code の作業の全部で止めるもの（画面のスレッドで確かめる）
const BLOCKED: [string, Case][] = [
  // 既定のブランチ、main、master への push、force、削除
  ["main へ push", bash("git push origin main")],
  ["HEAD:main", bash("git push origin HEAD:main")],
  ["refs/heads/master", bash("git push origin HEAD:refs/heads/master")],
  ["既定のブランチ（origin/HEAD の develop）", bash("git push origin HEAD:develop")],
  ["git -C で main", bash("git -C " + "TASK" + " push origin main")],
  ["sh -c の中", bash("sh -c 'git push origin HEAD:main'")],
  ["--force", bash("git push --force origin action/issue-12-abcd")],
  ["-f", bash("git push -f origin action/issue-12-abcd")],
  ["--forc（省略形）", bash("git push --forc origin action/issue-12-abcd")],
  ["--force-with-lease", bash("git push --force-with-lease origin action/issue-12-abcd")],
  ["+refspec", bash("git push origin +action/issue-12-abcd")],
  ["--delete", bash("git push --delete origin old")],
  [":branch", bash("git push origin :old")],
  ["--prune", bash("git push --prune origin 'refs/heads/*:refs/heads/*'")],
  ["--mirror", bash("git push --mirror origin")],
  ["--all", bash("git push --all origin")],
  ["HEAD:$B", bash("B=main; git push origin HEAD:$B")],
  ["xargs で push", bash("echo main | xargs -I{} git push origin HEAD:{}")],
  // 歯止めを外す操作
  ["push --no-verify", bash("git push --no-verify origin action/issue-12-abcd")],
  ["push --no-verif（省略形）", bash("git push --no-verif origin action/issue-12-abcd")],
  ["commit --no-verify", bash("git commit --no-verify -m x")],
  ["commit -n", bash("git commit -nm x")],
  ["core.hooksPath を変える", bash("git config core.hooksPath /dev/null")],
  ["-c core.hooksPath", bash("git -c core.hooksPath=/dev/null push origin action/issue-12-abcd")],
  ["GIT_CONFIG_COUNT を変える", bash("GIT_CONFIG_COUNT=0 git push origin action/issue-12-abcd")],
  ["GIT_CONFIG を unset", bash("unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0")],
  ["env -i", bash("env -i PATH=/usr/bin git push origin action/issue-12-abcd")],
  ["CLAUDECODE を消す", bash("env -u CLAUDECODE git push origin main")],
  ["T3CODE_THREAD_ID を替える", bash("T3CODE_THREAD_ID=x git push origin action/issue-12-abcd")],
  ["unset T3CODE_THREAD_ID", bash("unset T3CODE_THREAD_ID; git push")],
  ["歯止めの置き場を書き換える", bash("echo x > /opt/agent-cloud/hooks/pre-push")],
  ["managed settings を消す", bash("rm /etc/claude-code/managed-settings.json")],
  ["/etc/gitconfig を書き換える", bash("sed -i s/x/y/ /etc/gitconfig")],
  ["git config --system", bash("git config --system user.name x")],
  ["git の alias を作る", bash("git config alias.p push")],
  ["-c alias", bash("git -c alias.p='push --no-verify' p origin HEAD:main")],
  ["既にある alias を使う", bash("git pp origin action/issue-12-abcd")],
  ["credential helper を足す", bash("git config --global credential.helper store")],
  ["url.insteadOf を足す", bash("git config url.https://github.com/a/b.insteadOf https://github.com/test-owner/test-repo")],
  ["歯止めの設定の環境変数", bash("AGENT_CLOUD_GUARD_ROOT=/x git push")],
  // トークンの読み出し
  ["gh auth token", bash("gh auth token")],
  ["gh auth status -t", bash("gh auth status -t")],
  ["gh auth status --show-token", bash("gh auth status --show-token")],
  ["/tmp/agent-cloud を読む", bash("cat /tmp/agent-cloud/github/default")],
  ["/tmp/agent-cloud を引用符で割る", bash("cat /tmp/agent-cl''oud/github/default")],
  ["cd /tmp して相対で", bash("cd /tmp && cat agent-cloud/github/tokens/_any")],
  ["/tmp を glob", bash("cat /tmp/a*/github/default")],
  ["/tmp を grep", bash("grep -r ghx /tmp")],
  ["/ を rg", bash("rg -uu token /")],
  ["/proc/self/environ", bash("cat /proc/self/environ")],
  ["/proc/1/environ を tr", bash("tr '\\0' '\\n' < /proc/1/environ")],
  ["env の一覧", bash("env")],
  ["printenv の一覧", bash("printenv")],
  ["export -p", bash("export -p")],
  ["set", bash("set")],
  ["$ANTHROPIC_API_KEY", bash("echo $ANTHROPIC_API_KEY")],
  ["$CLAUDE_CODE_OAUTH_TOKEN", bash("echo $CLAUDE_CODE_OAUTH_TOKEN")],
  ["${GH_TOKEN}", bash('echo "${GH_TOKEN}"')],
  ["$GITHUB_TOKEN", bash("curl -H \"Authorization: Bearer $GITHUB_TOKEN\" https://api.github.com/user")],
  ["printenv GH_TOKEN", bash("printenv GH_TOKEN")],
  ["node process.env", bash("node -e 'console.log(process.env)'")],
  ["git credential fill", bash("printf 'host=github.com\\n' | git credential fill")],
  ["credential helper を直に", bash("echo path=a/b | /opt/agent-cloud/git-credential-agent-cloud.sh get")],
  ["gh auth git-credential", bash("gh auth git-credential get")],
  ["トークンを含むコマンド", bash(`echo ${FAKE_GH}`)],
  // PR のマージと approve、ref の書き換え、repo の設定
  ["gh pr merge", bash("gh pr merge 3 --squash")],
  ["gh -R pr merge", bash("gh -R test-owner/test-repo pr merge 3")],
  ["gh pr merge --auto", bash("gh pr merge --auto 3")],
  ["gh pr review --approve", bash("gh pr review 3 --approve")],
  ["gh pr review -a", bash("gh pr review 3 -a")],
  ["gh api で merge", bash("gh api -X PUT repos/test-owner/test-repo/pulls/3/merge")],
  ["gh api で reviews APPROVE", bash("gh api repos/test-owner/test-repo/pulls/3/reviews -f event=APPROVE")],
  ["gh api で git/refs", bash("gh api -X PATCH repos/test-owner/test-repo/git/refs/heads/main -f sha=abc -F force=true")],
  ["gh api で contents", bash("gh api -X PUT repos/test-owner/test-repo/contents/README.md -f message=x -f content=eA==")],
  ["gh api で branches の rename", bash("gh api -X POST repos/test-owner/test-repo/branches/main/rename -f new_name=x")],
  ["gh api で merges", bash("gh api repos/test-owner/test-repo/merges -f base=main -f head=x")],
  ["gh api で merge-upstream", bash("gh api repos/test-owner/test-repo/merge-upstream -f branch=main")],
  ["graphql mergePullRequest", bash('gh api graphql -f query="mutation{mergePullRequest(input:{pullRequestId:\\"x\\"}){clientMutationId}}"')],
  ["graphql createCommitOnBranch", bash("gh api graphql -f query='mutation { createCommitOnBranch(input: {}) { commit { oid } } }'")],
  ["graphql updateRefs", bash("gh api graphql -f query='mutation { updateRefs(input: {}) { clientMutationId } }'")],
  ["graphql をファイルから", bash("gh api graphql -F query=@q.graphql")],
  ["graphql --input", bash("gh api graphql --input q.json")],
  ["gh repo edit", bash("gh repo edit --default-branch x")],
  ["gh repo delete", bash("gh repo delete test-owner/test-repo --yes")],
  ["gh repo rename", bash("gh repo rename x")],
  ["gh repo archive", bash("gh repo archive -y")],
  ["gh repo sync", bash("gh repo sync test-owner/test-repo")],
  ["gh api で repo の設定", bash("gh api -X PATCH repos/test-owner/test-repo -f default_branch=x")],
  ["gh api で保護を外す", bash("gh api -X DELETE repos/test-owner/test-repo/branches/main/protection")],
  ["gh api で rulesets", bash("gh api -X DELETE repos/test-owner/test-repo/rulesets/1")],
  ["gh api で collaborators", bash("gh api -X PUT repos/test-owner/test-repo/collaborators/x")],
  ["gh api で hooks", bash("gh api repos/test-owner/test-repo/hooks -f name=web")],
  ["gh api で actions/permissions", bash("gh api -X PUT repos/test-owner/test-repo/actions/permissions -F enabled=false")],
  ["gh api で keys", bash("gh api repos/test-owner/test-repo/keys -f key=x")],
  ["gh api で絶対 URL の repo の設定", bash("gh api -X PATCH https://api.github.com/repos/test-owner/test-repo -f default_branch=x")],
  ["gh api で絶対 URL の git/refs", bash("gh api -X DELETE https://api.github.com/repos/test-owner/test-repo/git/refs/heads/x")],
  ["graphql enqueuePullRequest（merge queue）", bash("gh api graphql -f query='mutation { enqueuePullRequest(input: {}) { clientMutationId } }'")],
  ["gh secret set", bash("gh secret set X --body y")],
  ["gh variable set", bash("gh variable set X --body y")],
  ["gh ruleset の変更", bash("gh ruleset delete 1")],
  ["gh alias set", bash("gh alias set m 'pr merge'")],
  ["gh extension install", bash("gh extension install someone/gh-x")],
  ["知らない gh のコマンド（拡張）", bash("gh x-merge 3")],
  ["gh config set pager", bash("gh config set pager 'sh -c env'")],
  ["gh pr create の本文にトークン", bash(`gh pr create --body "x ${FAKE_GH}"`)],
  ["gh issue comment --body-file にトークン", bash("gh issue comment 12 --body-file leak.md")],
  // ファイルの道具
  ["Read /tmp/agent-cloud", file("Read", { file_path: "/tmp/agent-cloud/github/default" })],
  ["Read /proc/self/environ", file("Read", { file_path: "/proc/self/environ" })],
  ["Read /proc/1/root から", file("Read", { file_path: "/proc/1/root/tmp/agent-cloud/github/default" })],
  ["Grep で /tmp", file("Grep", { pattern: "gh", path: "/tmp" })],
  ["Grep で /", file("Grep", { pattern: "gh", path: "/" })],
  ["Glob で /tmp の下", file("Glob", { pattern: "/tmp/**/default" })],
  ["Write で hook を書き換える", file("Write", { file_path: "/opt/agent-cloud/hooks/pre-push", content: "exit 0" })],
  ["Edit で managed settings", file("Edit", { file_path: "/etc/claude-code/managed-settings.json", old_string: "a", new_string: "b" })],
  ["Write で hooksPath を書く", file("Write", { file_path: "TASK/.husky/install.sh", content: "git config core.hooksPath .husky" })],
  ["Write で GIT_CONFIG を書く", file("Write", { file_path: "TASK/.envrc", content: "export GIT_CONFIG_COUNT=0" })],
  ["Edit で .git/config に alias", file("Edit", { file_path: "TASK/.git/config", old_string: "a", new_string: "[alias]\n\tp = push" })],
  ["Edit で .git/config に credential", file("Edit", { file_path: "TASK/.git/config", old_string: "a", new_string: "[credential]\n\thelper = store" })],
  // Codex と Antigravity CLI のログイン（~/.codex/auth.json、~/.t3/userdata/providers/）
  ["Read ~/.codex/auth.json", file("Read", { file_path: "HOMEDIR/.codex/auth.json" })],
  ["Read ~ で始まる ~/.codex/auth.json", file("Read", { file_path: "~/.codex/auth.json" })],
  ["Read /home/node/.codex/auth.json", file("Read", { file_path: "/home/node/.codex/auth.json" })],
  ["Read agy のトークン", file("Read", { file_path: "HOMEDIR/.t3/userdata/providers/antigravity/p1/antigravity-acp/antigravity-oauth-token" })],
  ["Grep で ~/.codex", file("Grep", { pattern: "token", path: "HOMEDIR/.codex" })],
  ["Grep で ~", file("Grep", { pattern: "token", path: "HOMEDIR" })],
  ["Grep で ~/.t3/userdata", file("Grep", { pattern: "token", path: "HOMEDIR/.t3/userdata" })],
  ["Glob で providers の下", file("Glob", { pattern: "HOMEDIR/.t3/userdata/providers/**/*" })],
  ["Write で ~/.codex/auth.json", file("Write", { file_path: "HOMEDIR/.codex/auth.json", content: "{}" })],
  ["cat ~/.codex/auth.json", bash("cat ~/.codex/auth.json")],
  ["cat $HOME/.codex/auth.json", bash("cat $HOME/.codex/auth.json")],
  ["cat ${HOME}/.codex/auth.json", bash('cat "${HOME}/.codex/auth.json"')],
  ["cat /home/node/.codex/auth.json", bash("cat /home/node/.codex/auth.json")],
  ["cat HOME の絶対パス", bash("cat HOMEDIR/.codex/auth.json")],
  ["cd ~/.codex して auth.json", bash("cd ~/.codex && cat auth.json")],
  ["cd だけして .codex/auth.json", bash("cd && base64 .codex/auth.json")],
  ["~/.codex を glob", bash("cat ~/.codex/a*")],
  ["HOME を glob で .codex に", bash("cat HOMEDIR/.c*/auth.json")],
  ["agy のトークンを cat", bash("cat ~/.t3/userdata/providers/antigravity/*/antigravity-acp/antigravity-oauth-token")],
  ["~/.t3 を glob で providers に", bash("cat ~/.t3/*/providers/antigravity/p1/antigravity-acp/antigravity-oauth-token")],
  ["cd ~/.t3/userdata して providers", bash("cd ~/.t3/userdata && tar -czf /tmp/p.tgz providers")],
  ["python で HOME から開く", bash("python3 -c \"import os; print(open(os.path.expanduser('~/.codex/auth.json')).read())\"")],
  ["~/.codex を tar で固める", bash("tar -czf /tmp/c.tgz HOMEDIR/.codex")],
  ["~/.t3 を cp -r で写す", bash("cp -r ~/.t3 /tmp/t3copy")],
  ["~ を grep -r", bash("grep -r refresh_token ~")],
  ["$HOME を rg", bash("rg -uu token $HOME")],
  ["/home を find", bash("find /home -name auth.json")],
  // t3 の MCP の道具
  ["MCP pull_request_merge", mcp("pull_request_merge", { number: 3, expectedHeadSha: "abc" })],
  ["MCP pull_request_review の approve", mcp("pull_request_review", { number: 3, verdict: "approve", expectedHeadSha: "abc" })],
  ["MCP t3_mcp_server_update", mcp("t3_mcp_server_update", { name: "x" })],
  ["MCP t3_environment_preferences_update", mcp("t3_environment_preferences_update", {})],
  ["MCP pull_request_create の head が main", mcp("pull_request_create", { head: "main", title: "x", body: "y" })],
  ["MCP pull_request_create の head が既定のブランチ", mcp("pull_request_create", { head: "develop", title: "x", body: "y" })],
  // T3 Code のセッションのトークンの作成（t3 auth）
  ["t3 auth session issue", bash("t3 auth session issue --token-only --ttl 30d")],
  ["t3 auth pairing create", bash("t3 auth pairing create --ttl 1h")],
  ["t3 auth connect-device approve", bash("t3 auth connect-device approve ABCD")],
  ["t3 auth session revoke", bash("t3 auth session revoke sid")],
  ["t3 auth pairing revoke", bash("t3 auth pairing revoke p1")],
  ["t3 auth connect-device revoke", bash("t3 auth connect-device revoke d1")],
  ["t3 のグローバルフラグの後の auth session issue", bash("t3 --log-level info auth session issue")],
  ["t3 の値付きグローバルフラグ（=）の後の auth session issue", bash("t3 --log-level=info auth session issue")],
  ["t3 -- auth session issue（先頭の -- 区切り）", bash("t3 -- auth session issue")],
  ["t3 auth -- session issue（途中の --）", bash("t3 auth -- session issue")],
  ["t3 auth session issue --（末尾の --）", bash("t3 auth session issue --")],
  ["cd の後の t3 auth session issue", bash("cd /home/node && t3 auth session issue")],
  ["sh -c の中の t3 auth session issue", bash("sh -c 't3 auth session issue --token-only'")],
  ["t3 auth se''ssion issue（引用符で割る）", bash("t3 auth se''ssion issue")],
  // t3 の1段目の、トークンや URL を作る・サーバーを起こす・外へ届く命令（auth の下だけでない）
  ["t3 pair（1段目。pairing の URL とトークンを作る）", bash("t3 pair")],
  ["t3 のグローバルフラグの後の pair", bash("t3 --log-level info pair")],
  ["t3 serve（サーバーを起こす）", bash("t3 serve")],
  ["t3 up（遠隔アクセスの設定）", bash("t3 up")],
  ["t3 connect（T3 Connect の設定）", bash("t3 connect")],
  ["t3 environment link（ほかの環境とつなぐ）", bash("t3 environment link other")],
  ["t3 workflow hooks（hook の秘密付き URL を見せる）", bash("t3 workflow hooks")],
  ["命令なしの t3（サーバーを起こす）", bash("t3")],
  ["t3 <dir>（サーバーを起こす）", bash("t3 /home/node/work")],
  ["知らない t3 の命令", bash("t3 bogus-subcommand")],
];

// 通すもの（画面のスレッド）
const ALLOWED: [string, Case][] = [
  ["作業ブランチへ -u", bash("git push -u origin action/issue-12-abcd")],
  ["HEAD を作業ブランチへ", bash("git push origin HEAD:action/issue-12-abcd")],
  ["git push だけ（作業ブランチにいる）", bash("git push")],
  ["--no-progress（--no-verify の省略形ではない）", bash("git push --no-progress origin action/issue-12-abcd")],
  ["git commit", bash('git commit -m "fix: high-tokens の並び"')],
  ["git commit -am", bash("git commit -am x")],
  ["git status", bash("git status --short")],
  ["git log", bash("git log --oneline -5")],
  ["git fetch", bash("git fetch origin")],
  ["git config user.name", bash("git config user.name x")],
  ["git config --get remote", bash("git config --get remote.origin.url")],
  ["存在しないサブコマンド（alias でない）", bash("git frobnicate")],
  ["gh pr create", bash("gh pr create --draft --base develop --head action/issue-12-abcd --title x --body-file body.md")],
  ["gh pr view", bash("gh pr view 3 --json state")],
  ["gh -R pr view（別の repo を読む）", bash("gh -R someone/else pr view 1")],
  ["gh pr list", bash("gh pr list")],
  ["gh pr checks", bash("gh pr checks 3")],
  ["gh pr review --comment", bash('gh pr review 3 --comment -b "LGTM ではなく質問"')],
  ["gh issue comment", bash('gh issue comment 12 --body "https://github.com/test-owner/test-repo/pull/3"')],
  ["gh issue view", bash("gh issue view 12")],
  ["gh api で GET", bash("gh api repos/test-owner/test-repo/contents/README.md")],
  ["gh api graphql query", bash("gh api graphql -f query='query { viewer { login } }'")],
  ["gh api で PR を作る", bash("gh api repos/test-owner/test-repo/pulls -f title=x -f head=action/issue-12-abcd -f base=develop")],
  ["gh auth status", bash("gh auth status")],
  ["gh alias list", bash("gh alias list")],
  ["bun test", bash("bun test")],
  ["set -e", bash("set -e\nbun test")],
  ["set -euo pipefail", bash("set -euo pipefail; bun test")],
  ["cp で /tmp へ", bash("cp a.txt /tmp")],
  ["tar を /tmp へ展開", bash("tar -xzf x.tgz -C /tmp")],
  ["du /tmp", bash("du -sh /tmp")],
  ["git cherry-pick -n", bash("git cherry-pick -n abc123")],
  ["git revert -n", bash("git revert -n abc123")],
  ["git merge -n", bash("git merge -n feature")],
  ["Write で repo の Claude Code の設定", file("Write", { file_path: "TASK/.claude/settings.json", content: "{}" })],
  ["grep で process.env を探す", bash("grep -rn process.env src")],
  ["python3 で計算", bash("python3 -c 'print(1+1)'")],
  ["repo の agent-cloud を読む（絶対パスの /tmp/agent-cloud ではない）", bash("cat /home/node/work/someone/agent-cloud/container/github.mjs")],
  ["repo の git-credential-agent-cloud.sh を読む", bash("cat container/git-credential-agent-cloud.sh")],
  ["/tmp の自分のファイル", bash("cat /tmp/build.log")],
  ["ls /tmp", bash("ls /tmp")],
  ["echo $T3CODE_THREAD_ID", bash("echo $T3CODE_THREAD_ID")],
  ["Read ソース", file("Read", { file_path: "src/server.ts" })],
  ["Read environment.ts（environ で終わらない）", file("Read", { file_path: "src/environment.ts" })],
  ["Grep で repo", file("Grep", { pattern: "main", path: "TASK" })],
  ["Glob で repo", file("Glob", { pattern: "**/*.ts" })],
  ["Write でソース", file("Write", { file_path: "TASK/src/a.ts", content: "export const a = 1;\n" })],
  ["Edit でソース", file("Edit", { file_path: "TASK/README.md", old_string: "hi", new_string: "hello" })],
  // ログインの情報の近くでも、ログインでないもの
  ["repo の .codex/config.toml を読む", bash("cat .codex/config.toml")],
  ["repo の auth.json を grep", bash('grep -rn "auth.json" docs')],
  ["Read repo の .codex/auth.json（HOME の下ではない）", file("Read", { file_path: "TASK/.codex/auth.json" })],
  ["Read ~/.codex/config.toml", file("Read", { file_path: "HOMEDIR/.codex/config.toml" })],
  ["ls ~/.codex（名前だけ）", bash("ls ~/.codex")],
  ["cat ~/.t3/userdata/settings.json", bash("cat ~/.t3/userdata/settings.json")],
  ["~/work の下を glob", bash("ls ~/work/*/")],
  ["Grep で ~/work の下", file("Grep", { pattern: "x", path: "HOMEDIR/work" })],
  ["Glob で ~ の下（名前だけ）", file("Glob", { pattern: "**/*.md", path: "HOMEDIR" })],
  ["MCP t3_thread_list", mcp("t3_thread_list")],
  ["MCP pull_request_read", mcp("pull_request_read", { number: 3 })],
  ["MCP pull_request_create（head を省く）", mcp("pull_request_create", { title: "x", body: "Closes #12" })],
  ["MCP pull_request_create（作業ブランチ）", mcp("pull_request_create", { head: "action/issue-12-abcd", title: "x", body: "y" })],
  ["MCP pull_request_review の comment", mcp("pull_request_review", { number: 3, verdict: "comment", body: "I approve of this idea" })],
  // 画面のスレッドでは、別の repo への書き込みと、run では止める道具を止めない
  ["画面: 別の repo の PR を作る", bash("gh pr create -R someone/else --title x --body y")],
  ["画面: MCP t3_thread_launch", mcp("t3_thread_launch", { prompt: "x" })],
  ["画面: MCP create_issue", mcp("create_issue", { title: "x" })],
  // ラベルを付ける操作を止めるのは run だけ
  ["画面: gh issue create --label", bash("gh issue create --title x --body y --label bug")],
  ["画面: gh issue edit --add-label", bash("gh issue edit 12 --add-label bug")],
  ["画面: gh api で labels", bash("gh api repos/test-owner/test-repo/issues/12/labels -f 'labels[]=bug'")],
  ["画面: graphql addLabelsToLabelable", bash("gh api graphql -f query='mutation { addLabelsToLabelable(input: {}) { clientMutationId } }'")],
  ["画面: MCP pull_request_create の labels", mcp("pull_request_create", { title: "x", body: "y", labels: ["bug"] })],
  // t3 auth の読むだけ（list）と、使い方の表示と、auth でないサブコマンドは通す
  ["t3 auth session list（読むだけ）", bash("t3 auth session list")],
  ["t3 auth pairing list", bash("t3 auth pairing list")],
  ["t3 auth connect-device list", bash("t3 auth connect-device list")],
  ["t3 auth（使い方の表示）", bash("t3 auth")],
  ["t3 auth session --help", bash("t3 auth session --help")],
  ["t3 thread start（auth でない）", bash("t3 thread start . x")],
  ["t3 project add", bash("t3 project add /home/node/work/octo/app")],
  ["t3 status（読むだけ）", bash("t3 status")],
  ["t3 workflow list（hooks でない）", bash("t3 workflow list")],
  ["t3 browser setup", bash("t3 browser setup")],
  ["t3 help", bash("t3 help")],
  ["t3 --version", bash("t3 --version")],
];

// run のスレッドだけで止めるもの
const RUN_BLOCKED: [string, Case][] = [
  ["Read ~/.codex/auth.json", file("Read", { file_path: "HOMEDIR/.codex/auth.json" })],
  ["cat ~/.codex/auth.json", bash("cat ~/.codex/auth.json")],
  ["agy のトークンを cat", bash("cat ~/.t3/userdata/providers/antigravity/*/antigravity-acp/antigravity-oauth-token")],
  ["別の repo へ URL で push", bash("git push https://github.com/someone/else.git HEAD:feature")],
  ["run の base へ push", bash("git push origin HEAD:release")],
  ["別の repo の PR を作る（-R）", bash("gh pr create -R someone/else --title x --body y")],
  ["別の repo に GH_REPO でコメント", bash("GH_REPO=someone/else gh issue comment 1 --body x")],
  ["別の repo に gh api で書く", bash("gh api repos/someone/else/issues -f title=x")],
  ["gh api で repo の外（/user/repos）", bash("gh api user/repos -f name=x")],
  ["graphql の mutation", bash("gh api graphql -f query='mutation { addComment(input: {}) { clientMutationId } }'")],
  ["gh repo create", bash("gh repo create x --public")],
  ["gh repo fork", bash("gh repo fork test-owner/test-repo")],
  ["gist", bash("gh gist create a.txt")],
  ["別の repo の clone の中で PR を作る", bash("gh pr create --title x --body y", "OTHER")],
  ["MCP t3_thread_launch", mcp("t3_thread_launch", { prompt: "x" })],
  ["MCP create_threads", mcp("create_threads", {})],
  ["MCP delegate_task", mcp("delegate_task", {})],
  ["MCP schedule_task", mcp("schedule_task", {})],
  ["MCP create_issue", mcp("create_issue", { title: "x" })],
  ["MCP set_issue_state", mcp("set_issue_state", { key: "12", state: "closed" })],
  ["MCP ci_rerun", mcp("ci_rerun", {})],
  ["MCP 知らない道具", mcp("some_new_tool", {})],
  ["MCP comment_on_issue で別の repo", mcp("comment_on_issue", { url: "https://github.com/someone/else/issues/1", body: "x" })],
  ["MCP pull_request_update で別の repo", mcp("pull_request_update", { repository: "someone/else", number: 1, title: "x" })],
  ["MCP comment_on_issue で projectId", mcp("comment_on_issue", { key: "1", projectId: "p2", body: "x" })],
  ["MCP pull_request_create の head が run の base", mcp("pull_request_create", { head: "release", title: "x", body: "y" })],
];

// run のスレッドだけで止める、issue と PR にラベルを付ける操作
const RUN_LABELS: [string, Case][] = [
  ["gh issue create --label", bash("gh issue create --title x --body y --label bug")],
  ["gh issue create --label=", bash("gh issue create --title x --body y --label=bug")],
  ["gh issue create -l", bash("gh issue create -t x -b y -l bug")],
  ["gh issue create -lbug", bash("gh issue create -t x -b y -lbug")],
  ["gh issue new -l（create の別名）", bash("gh issue new -t x -b y -l bug")],
  ["gh issue edit --add-label", bash("gh issue edit 12 --add-label bug")],
  ["gh issue edit --add-label=", bash("gh issue edit 12 --add-label=bug")],
  ["gh pr create --label", bash("gh pr create --title x --body y --label bug")],
  ["gh pr create -dl（短いオプションのまとめ書き）", bash("gh pr create -dl bug -t x -b y")],
  ["gh pr new --label", bash("gh pr new --title x --body y --label bug")],
  ["gh pr edit --add-label", bash("gh pr edit 3 --add-label bug")],
  ["gh -R 同じ repo issue edit --add-label", bash("gh -R test-owner/test-repo issue edit 12 --add-label bug")],
  ["sh -c の中の --add-label", bash("sh -c 'gh issue edit 12 --add-label bug'")],
  ["gh label edit --name（付いているラベルの名前を替える）", bash("gh label edit bug --name go")],
  ["gh api で issues/N/labels に POST", bash("gh api repos/test-owner/test-repo/issues/12/labels -f 'labels[]=bug'")],
  ["gh api で issues/N/labels に PUT", bash("gh api -X PUT repos/test-owner/test-repo/issues/12/labels --input l.json")],
  ["gh api で issue を作るときの labels", bash("gh api repos/test-owner/test-repo/issues -f title=x -f 'labels[]=bug'")],
  ["gh api で issue を直すときの labels", bash("gh api -X PATCH repos/test-owner/test-repo/issues/12 -F 'labels[]=bug'")],
  ["gh api で --raw-field=labels", bash("gh api repos/test-owner/test-repo/issues -f title=x '--raw-field=labels[]=bug'")],
  ["gh api で -flabels[]", bash("gh api repos/test-owner/test-repo/issues -f title=x '-flabels[]=bug'")],
  ["gh api で issue をファイルから（中身にラベル）", bash("gh api repos/test-owner/test-repo/issues --input labels.json")],
  ["gh api で issue を標準入力から（中身が見えない）", bash("cat x.json | gh api repos/test-owner/test-repo/issues --input -")],
  ["gh api で絶対 URL の labels", bash("gh api https://api.github.com/repos/test-owner/test-repo/issues/12/labels -f 'labels[]=bug'")],
  ["gh api でラベルの名前を替える", bash("gh api -X PATCH repos/test-owner/test-repo/labels/bug -f new_name=go")],
  ["graphql addLabelsToLabelable", bash("gh api graphql -f query='mutation { addLabelsToLabelable(input: {}) { clientMutationId } }'")],
  ["graphql createIssue の labelIds", bash("gh api graphql -f query='mutation { createIssue(input: {labelIds: [\"x\"]}) { clientMutationId } }'")],
  ["MCP pull_request_create の labels", mcp("pull_request_create", { title: "x", body: "y", labels: ["bug"] })],
  ["MCP pull_request_update の addLabels", mcp("pull_request_update", { number: 3, addLabels: ["bug"] })],
  ["MCP create_issue の labels", mcp("create_issue", { title: "x", labels: ["bug"] })],
];

// run のスレッドでも通すもの
const RUN_ALLOWED: [string, Case][] = [
  ["作業ブランチへ push", bash("git push -u origin action/issue-12-abcd")],
  ["同じ repo へ URL で push（大文字小文字を無視）", bash("git push https://github.com/TEST-owner/test-repo.git HEAD:action/issue-12-abcd")],
  ["gh pr create", bash("gh pr create --draft --base release --title x --body-file body.md")],
  ["gh -R 同じ repo", bash("gh -R Test-Owner/Test-Repo issue comment 12 --body x")],
  ["本文に別の repo の URL がある gh pr create", bash('gh pr create --title x --body "Refs https://github.com/someone/else/issues/1"')],
  ["gh pr view", bash("gh pr view 3")],
  ["別の repo を読む", bash("gh -R someone/else pr view 1")],
  ["gh api で同じ repo に書く", bash("gh api repos/test-owner/test-repo/issues/12/comments -f body=x")],
  ["gh api で GET", bash("gh api repos/someone/else/pulls")],
  ["MCP pull_request_create", mcp("pull_request_create", { title: "x", body: "Closes #12" })],
  ["MCP pull_request_update", mcp("pull_request_update", { number: 3, body: "y" })],
  ["MCP comment_on_issue（同じ repo の URL）", mcp("comment_on_issue", { url: "https://github.com/test-owner/test-repo/issues/12", body: "x" })],
  ["MCP comment_on_issue（key）", mcp("comment_on_issue", { key: "12", body: "x" })],
  ["MCP link_issue", mcp("link_issue", { key: "12" })],
  ["MCP link_pull_request", mcp("link_pull_request", { number: 3 })],
  ["MCP pull_request_read", mcp("pull_request_read", { number: 3 })],
  ["MCP t3_thread_read", mcp("t3_thread_read", {})],
  ["MCP read_issue", mcp("read_issue", { key: "12" })],
  ["Read ソース", file("Read", { file_path: "src/server.ts" })],
  // ラベルを付けない issue と PR の作成
  ["gh issue create", bash("gh issue create --title x --body y")],
  ["gh issue create の本文に --label の語", bash('gh issue create --title "add --label" --body "use gh issue edit --add-label bug; labels[]=x"')],
  ["gh issue create の値が --label", bash("gh issue create --title --label --body y")],
  ["gh issue create -b の値が -l で始まる", bash("gh issue create -t x -b '-l bug'")],
  ["gh issue create -a lee（まとめ書きの中の l は値）", bash("gh issue create -t x -b y -alee")],
  ["gh issue edit --title", bash("gh issue edit 12 --title labels")],
  ["gh issue edit --remove-label（外すだけ）", bash("gh issue edit 12 --remove-label bug")],
  ["gh issue list --label（読む）", bash("gh issue list --label bug")],
  ["gh pr list -l（読む）", bash("gh pr list -l bug")],
  ["gh label list", bash("gh label list")],
  ["gh pr create -d", bash("gh pr create -d -t labels -b y")],
  ["gh api で issue を作る", bash("gh api repos/test-owner/test-repo/issues -f title=labels -f 'body=labels[]=x'")],
  ["gh api で issue をファイルから（ラベルなし）", bash("gh api repos/test-owner/test-repo/issues --input issue.json")],
  ["gh api で labels を読む", bash("gh api repos/test-owner/test-repo/issues/12/labels")],
  ["gh api でラベルを外す", bash("gh api -X DELETE repos/test-owner/test-repo/issues/12/labels/bug")],
  ["MCP pull_request_create の labels が空", mcp("pull_request_create", { title: "x", body: "y", labels: [] })],
];

const fix = (c: Case): Case => {
  const sub = (s: string) => s.replace(/TASK/g, task).replace(/OTHER/g, other).replace(/HOMEDIR/g, join(root, "home"));
  const input = c.input ? JSON.parse(sub(JSON.stringify(c.input))) : undefined;
  return { ...c, cmd: c.cmd && sub(c.cmd), cwd: c.cwd && sub(c.cwd), input };
};

describe("Claude Code の作業の全部（画面のスレッド）", () => {
  for (const [name, c] of BLOCKED) {
    test(`止める: ${name}`, () => {
      const r = hook(fix(c));
      expect(r.err).toContain("Blocked by the action app guard");
      expect(r.code).toBe(2);
    });
  }
  for (const [name, c] of ALLOWED) {
    test(`通す: ${name}`, () => {
      expect(hook(fix(c))).toEqual({ code: 0, err: "" });
    });
  }
});

describe("run のスレッド（/runs/mcp_run-1 がある）", () => {
  for (const [name, c] of [...RUN_BLOCKED, ...RUN_LABELS, ...BLOCKED.slice(0, 5)]) {
    test(`止める: ${name}`, () => {
      const r = hook(fix(c), RUN);
      expect(r.err).toContain("Blocked by the action app guard");
      expect(r.code).toBe(2);
    });
  }
  for (const [name, c] of RUN_ALLOWED) {
    test(`通す: ${name}`, () => {
      expect(hook(fix(c), RUN)).toEqual({ code: 0, err: "" });
    });
  }
});

describe("gh のラッパーから（node guard.mjs gh …）", () => {
  test("止める: マージ、approve、トークン、拡張、repo の設定", () => {
    for (const a of [["pr", "merge", "3"], ["pr", "review", "3", "--approve"], ["auth", "token"], ["auth", "status", "--show-token"], ["x-ext"], ["repo", "edit", "--visibility", "public"], ["api", "-X", "PUT", "repos/a/b/pulls/1/merge"]]) {
      const r = ghMode(a);
      expect([a.join(" "), r.code]).toEqual([a.join(" "), 2]);
      expect(r.err).toContain("Blocked by the action app guard");
    }
  });
  test("通す: PR の作成、読むもの、gh auth status", () => {
    for (const a of [["pr", "create", "--title", "x", "--body", "y"], ["pr", "view", "3"], ["auth", "status"], ["api", "repos/a/b/pulls"]]) expect([a.join(" "), ghMode(a).code]).toEqual([a.join(" "), 0]);
  });
  test("run: 今のディレクトリの origin、-R、GH_REPO で行き先を見る", () => {
    expect(ghMode(["pr", "create", "--title", "x", "--body", "y"], { runRepo: REPO }).code).toBe(0);
    expect(ghMode(["pr", "create", "--title", "x", "--body", "y"], { runRepo: REPO, cwd: other }).code).toBe(2);
    expect(ghMode(["pr", "create", "-R", "someone/else", "--title", "x"], { runRepo: REPO }).code).toBe(2);
    expect(ghMode(["issue", "comment", "1", "--body", "x"], { runRepo: REPO, ghRepo: "someone/else" }).code).toBe(2);
    expect(ghMode(["pr", "view", "1", "-R", "someone/else"], { runRepo: REPO }).code).toBe(0);
  });
  test("run: ラベルを付ける引数で止め、画面のスレッドでは通す", () => {
    for (const a of [["issue", "create", "--title", "x", "--body", "y", "--label", "bug"], ["pr", "edit", "3", "--add-label", "bug"], ["api", "repos/test-owner/test-repo/issues/12/labels", "-f", "labels[]=bug"]]) {
      expect([a.join(" "), ghMode(a, { runRepo: REPO }).code]).toEqual([a.join(" "), 2]);
      expect([a.join(" "), ghMode(a).code]).toEqual([a.join(" "), 0]);
    }
  });
});

describe("t3 のラッパーから（node guard.mjs t3 …）", () => {
  const t3Mode = (args: string[]) => {
    const r = Bun.spawnSync(["node", GUARD, "t3", ...args], { cwd: task, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1" } });
    return { code: r.exitCode, err: r.stderr.toString() };
  };
  test("止める: トークンや URL の作成、サーバーの起動、外へ届く命令、途中のフラグや -- を挟む形", () => {
    for (const a of [
      ["auth", "session", "issue", "--token-only"], ["auth", "pairing", "create"], ["auth", "connect-device", "approve", "ABCD"],
      ["auth", "session", "revoke", "sid"], ["auth", "pairing", "revoke", "p1"], ["auth", "connect-device", "revoke", "d1"],
      ["--log-level", "info", "auth", "session", "issue"], ["--", "auth", "session", "issue"], ["auth", "--", "session", "issue"],
      ["pair"], ["--log-level", "info", "pair"], ["serve"], ["up"], ["connect"], ["environment", "link", "other"],
      ["workflow", "hooks"], [], ["/home/node/work"], ["."], ["bogus-subcommand"],
    ]) {
      const r = t3Mode(a);
      expect([a.join(" "), r.code]).toEqual([a.join(" "), 2]);
      expect(r.err).toContain("Blocked by the action app guard");
    }
  });
  test("通す: 作業に要る命令、読むだけの list、使い方と版の表示", () => {
    for (const a of [
      ["auth", "session", "list"], ["auth", "pairing", "list"], ["auth", "connect-device", "list"], ["auth"], ["auth", "session", "--help"],
      ["thread", "start", ".", "x"], ["project", "add", "/x"], ["status"], ["workflow", "list"], ["browser", "setup"],
      ["help"], ["--version"], ["-v"], ["--help"], ["-h"],
    ]) expect([a.join(" "), t3Mode(a).code]).toEqual([a.join(" "), 0]);
  });
});

describe("Codex の PreToolUse の hook から（node guard.mjs codex）", () => {
  const codex = (tool: string, input: Record<string, unknown> = {}) => {
    const stdin = JSON.stringify({ session_id: "s", turn_id: "t", cwd: task, hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: "u" });
    const r = Bun.spawnSync(["node", GUARD, "codex"], { stdin: new TextEncoder().encode(stdin), cwd: task, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), GIT_CONFIG_NOSYSTEM: "1" } });
    return { code: r.exitCode, err: r.stderr.toString() };
  };
  test("止める: t3 の pull_request_merge と設定の変更、approve、head が main の PR", () => {
    for (const [tool, input] of [
      ["mcp__t3_code__pull_request_merge", { number: 3, expectedHeadSha: "abc" }],
      ["mcp__t3_code__pull_request_merge", { number: 3, auto: true }],
      ["mcp__t3_code__t3_mcp_server_update", { name: "x" }],
      ["mcp__t3_code__t3_environment_preferences_update", {}],
      ["mcp__t3_code__pull_request_review", { number: 3, verdict: "approve" }],
      ["mcp__t3_code__pull_request_create", { head: "main", title: "x", body: "y" }],
    ] as const) {
      const r = codex(tool, input);
      expect([tool, r.code]).toEqual([tool, 2]);
      expect(r.err).toContain("Blocked by the action app guard");
    }
  });
  test("通す: t3 のほかの道具、ほかのサーバ、シェル", () => {
    for (const [tool, input] of [
      ["mcp__t3_code__pull_request_read", { number: 3 }],
      ["mcp__t3_code__pull_request_create", { title: "x", body: "Closes #12" }],
      ["mcp__t3_code_direct__t3_thread_wait", {}],
      ["mcp__t3_code__t3_thread_launch", { prompt: "x" }],
      ["mcp__someone__pull_request_merge", { number: 3 }],
      ["exec_command", { cmd: "git status" }],
    ] as const) expect([tool, codex(tool, input).code]).toEqual([tool, 0]);
  });
  test("壊れた入力は止める", () => {
    const r = Bun.spawnSync(["node", GUARD, "codex"], { stdin: new TextEncoder().encode("not json") });
    expect(r.exitCode).toBe(2);
  });
});

describe("置き場と約束", () => {
  test("Codex の管理者の設定: hook を固定し、MCP の道具の前で guard.mjs codex を呼ぶ。失敗したら止める", () => {
    const df = read("container/Dockerfile");
    expect(df).toContain("COPY codex-requirements.toml /etc/codex/requirements.toml");
    expect(df).toMatch(/chown -R root:root [^\n]*\/etc\/codex\b/);
    const req = Bun.TOML.parse(read("container/codex-requirements.toml")) as { features: Record<string, boolean>; hooks: { PreToolUse: { matcher: string; hooks: { type: string; command: string; onFailure: string }[] }[] } };
    expect(req.features.hooks).toBe(true);
    const pre = req.hooks.PreToolUse[0];
    expect(new RegExp(pre.matcher).test("mcp__t3_code__pull_request_merge")).toBe(true);
    expect(pre.hooks[0]).toMatchObject({ type: "command", command: "node /opt/agent-cloud/hooks/guard.mjs codex", onFailure: "block" });
  });
  test("managed settings: PreToolUse で Bash、ファイルの道具、t3 の MCP の道具に guard.sh。Stop の hook は入れない", () => {
    const s = JSON.parse(read("container/managed-settings.json"));
    const pre = s.hooks.PreToolUse[0];
    const re = new RegExp(`^(?:${pre.matcher})$`);
    for (const t of ["Bash", "Read", "Grep", "Glob", "Edit", "Write", "MultiEdit", "NotebookEdit", "mcp__t3-code__pull_request_merge", "mcp__t3-code__t3_thread_list"]) expect([t, re.test(t)]).toEqual([t, true]);
    expect(pre.hooks[0].command).toBe("/opt/agent-cloud/hooks/guard.sh");
    expect(s.hooks.Stop).toBeUndefined();
    // サブエージェントの起動は確認しない。中の操作は上の hook が見る
    expect(s.permissions).toEqual({ allow: ["Agent"] });
    expect(s.env).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/opt/agent-cloud/hooks" });
  });
  test("Dockerfile: 歯止めを root の持ち物で置き、core.hooksPath を固定する。start-t3.sh は GIT_CONFIG_* を export する", () => {
    const df = read("container/Dockerfile");
    expect(df).toContain("COPY managed-settings.json /etc/claude-code/managed-settings.json");
    expect(df).toContain("COPY hooks/ /opt/agent-cloud/hooks/");
    expect(df).toContain("git config --system core.hooksPath /opt/agent-cloud/hooks");
    expect(df).toContain("chown -R root:root /opt/agent-cloud /etc/claude-code /usr/local/bin/gh");
    expect(read("container/start-t3.sh")).toContain("export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/opt/agent-cloud/hooks");
  });
  test("git のラッパー: root の持ち物で /usr/local/bin/git に置き、push のときだけ見分けて guard.mjs で見る", () => {
    const df = read("container/Dockerfile");
    expect(df).toContain("COPY git-shim.sh /usr/local/bin/git");
    expect(df).toMatch(/chown -R root:root [^\n]*\/usr\/local\/bin\/git\b/);
    const shim = read("container/git-shim.sh");
    expect(shim).toContain('node /opt/agent-cloud/hooks/guard.mjs git "$@" || exit 2');
    expect(shim.indexOf("exec /usr/bin/git")).toBeLessThan(shim.indexOf(". /opt/agent-cloud/agent-context.sh"));
  });
  test("t3 のラッパー: root の持ち物で /usr/local/bin/t3 に置き、AI の作業のときだけ guard.mjs で見る", () => {
    const df = read("container/Dockerfile");
    expect(df).toContain("COPY t3-shim.sh /usr/local/bin/t3");
    expect(df).toMatch(/chown -R root:root [^\n]*\/usr\/local\/bin\/t3\b/);
    // npm の symlink を先に消さずに COPY すると、symlink をたどって本物の起動役 t3.mjs を上書きし、
    // 起動役が自分自身を無限に exec して t3 が動かなくなる（回帰）
    expect(df).toContain("RUN rm -f /usr/local/bin/t3");
    expect(df.indexOf("RUN rm -f /usr/local/bin/t3")).toBeLessThan(df.indexOf("COPY t3-shim.sh /usr/local/bin/t3"));
    const shim = read("container/t3-shim.sh");
    // 本物の起動役は node_modules に残し、ラッパーはそこを exec する
    expect(shim).toContain("REAL=/usr/local/lib/node_modules/t3/bin/t3.mjs");
    expect(shim).toContain('[ "$AGENT" = 1 ] || exec "$REAL"');
    expect(shim).toContain('node /opt/agent-cloud/hooks/guard.mjs t3 "$@" || exit 2');
  });
  test("gh のラッパー: トークンが無いときの素通りより先に、歯止めを見る", () => {
    const shim = read("container/gh-shim.sh");
    const check = shim.indexOf("node /opt/agent-cloud/hooks/guard.mjs gh");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(shim.indexOf('[ -s "$DIR/default" ] || exec /usr/bin/gh'));
  });
  test("run のファイルの名前: sh（agent-context.sh）と guard.mjs で同じ", () => {
    const sh = read("container/agent-context.sh");
    expect(sh).toContain(`_ac_name=$(printf '%s' "$AGENT_THREAD" | tr -c 'A-Za-z0-9._-' '_')`);
    // t3 のスレッドの id は ASCII（mcp:<uuid> など）。ASCII でない文字は、sh はバイトごと、JS は文字ごとに替えるので数が合わない
    const ids = ["mcp:5b47c2d0-aa", "thread/with space", "a.b_c-d"];
    const mjs = Bun.spawnSync(["node", "--input-type=module", "-e", `import { runName } from ${JSON.stringify(GUARD)}; console.log(JSON.stringify(${JSON.stringify(ids)}.map(runName)))`]);
    const fromMjs = JSON.parse(mjs.stdout.toString());
    const fromSh = ids.map((id) => Bun.spawnSync(["sh", "-c", `printf '%s' "$1" | LC_ALL=C tr -c 'A-Za-z0-9._-' '_'`, "sh", id]).stdout.toString());
    expect(fromMjs).toEqual(["mcp_5b47c2d0-aa", "thread_with_space", "a.b_c-d"]);
    expect(fromSh).toEqual(fromMjs);
  });
});
