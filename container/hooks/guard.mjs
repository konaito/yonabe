// action の歯止めの中身（/opt/agent-cloud/hooks/guard.mjs）。4つの呼ばれ方がある
//   1. Claude Code の PreToolUse の hook（guard.sh から。/etc/claude-code/managed-settings.json）。入力は hook の JSON（標準入力）
//   2. gh のラッパー（/usr/local/bin/gh）から `node guard.mjs gh <引数…>`。コンテナの中の AI の作業のときだけ呼ばれる
//   3. git のラッパー（/usr/local/bin/git）から `node guard.mjs git <引数…>`。AI の作業の push と、alias かもしれないときだけ呼ばれる
//   4. Codex の PreToolUse の hook（/etc/codex/requirements.toml）から `node guard.mjs codex`。t3 の MCP の道具だけを見る
//   5. t3 のラッパー（/usr/local/bin/t3）から `node guard.mjs t3 <引数…>`。コンテナの中の AI の作業のときだけ呼ばれる
// 止めるときは exit 2 で、理由を1行 stderr に書く（claude に届く）。検査が落ちたときも止める。
//
// 止めるもの（Claude Code の作業の全部。API から始めた run も、画面から本人が頼んだスレッドも）
//   - 既定のブランチ、main、master への push、force push、リモートのブランチの削除
//   - PR のマージと approve、ref の書き換え、repo の設定の変更
//   - トークンの読み出し（gh auth token、/tmp/agent-cloud、/proc/*/environ、環境変数の一覧、credential helper）
//   - T3 Code のトークンや pairing の URL の作成（t3 auth session issue、t3 auth pairing create、t3 pair）、サーバーの起動（t3 serve、命令なしの t3）。1段目は許可リスト
//   - Codex と Antigravity CLI のログインの読み出し（~/.codex/auth.json、~/.t3/userdata/providers/）。Codex と agy 自身は読める
//   - 歯止めを外す操作（--no-verify、core.hooksPath、GIT_CONFIG_*、/opt/agent-cloud などの書き換え、git の alias、env -i）
// run のスレッド（/tmp/agent-cloud/runs/<名前> があるもの）では、さらに対象の repo 以外への書き込みと、
// 許可リストに無い t3 の MCP の道具と、issue と PR にラベルを付ける操作を止める。
//
// 限界: 見ているのはコマンドの文字列と道具の引数だけである。スクリプトのファイルや python の中で組み立てた操作は見えない。
// push は git の pre-push（hooks/pre-push）とラッパー（git-shim.sh）、gh はラッパー（gh-shim.sh）でもう一度見るが、どれもコンテナの中の検査なので、
// トークンを読み出して curl などの別の道で GitHub を呼べば抜けられる。main への push とマージを確実に止めるには、
// GitHub の側のブランチ保護か ruleset が要る。
import { readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, resolve } from "node:path";

// run のファイルの置き場。テストだけが AGENT_CLOUD_GUARD_ROOT で差し替える。hook の環境は claude から受け継ぐもので、
// Bash のコマンドからは変えられない。この名前を含むコマンドは止める
const ROOT = process.env.AGENT_CLOUD_GUARD_ROOT || "/tmp/agent-cloud";
const MCP_PREFIX = "mcp__t3-code__";

class Block extends Error {}
const block = (reason) => {
  throw new Block(reason);
};

// ---------------- run のスレッド ----------------

/** T3CODE_THREAD_ID からファイルの名前を作る。[A-Za-z0-9._-] 以外の文字を _ に替える（agent-context.sh と同じ） */
export const runName = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, "_");

/** run のファイルを読む。無ければ null。repo= の無い壊れたファイルは repo "-"（どこにも一致しない）にする */
export function readRun(threadId) {
  if (!threadId) return null;
  const name = runName(threadId);
  if (name === "" || name === "." || name === "..") return null;
  let text;
  try {
    text = readFileSync(`${ROOT}/runs/${name}`, "utf8");
  } catch {
    return null;
  }
  const v = Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
  return { repo: (v.repo || "-").toLowerCase(), issue: v.issue ?? "", branch: v.branch ?? "", base: v.base ?? "" };
}

/** github.com の URL（https、git@、ssh）から小文字の owner/repo。github.com でなければ null */
export function githubRepoOf(url) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(String(url));
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** owner/repo か URL を小文字の owner/repo にする */
function repoOf(s) {
  if (typeof s !== "string") return null;
  const t = s.trim().replace(/^https?:\/\/(www\.)?/, "").replace(/^github\.com[/:]/, "").replace(/\.git$/, "");
  const m = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/.*)?$/.exec(t);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

// ---------------- シェルの字句解析（おおまか） ----------------

/**
 * コマンドを「単語の並び」の列に分ける。; && || | & 改行 ( ) $( ` で区切る。
 * 引用符とバックスラッシュは外して単語にする。区切りの直前の単語列と、その区切りを返す
 */
export function segments(cmd) {
  const out = [];
  let words = [];
  let cur = null;
  const push = () => {
    if (cur !== null) words.push(cur);
    cur = null;
  };
  const end = (sep) => {
    push();
    if (words.length > 0 || sep) out.push({ words, sep });
    words = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const next = cmd[i + 1];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      cur = (cur ?? "") + cmd.slice(i + 1, j === -1 ? cmd.length : j);
      i = j === -1 ? cmd.length : j;
      continue;
    }
    if (c === '"') {
      let s = "";
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === "\\" && j + 1 < cmd.length && '"\\$`'.includes(cmd[j + 1])) {
          s += cmd[j + 1];
          j++;
        } else s += cmd[j];
      }
      cur = (cur ?? "") + s;
      i = j;
      continue;
    }
    if (c === "\\") {
      if (next === "\n") {
        i++;
        continue;
      }
      cur = (cur ?? "") + (next ?? "");
      i++;
      continue;
    }
    if (c === "#" && cur === null) {
      while (i < cmd.length && cmd[i] !== "\n") i++;
      end("\n");
      continue;
    }
    if (c === " " || c === "\t") {
      push();
      continue;
    }
    if (c === "\n" || c === ";" || c === "(" || c === ")" || c === "`" || (c === "{" && cur === null) || (c === "}" && cur === null)) {
      end(c);
      continue;
    }
    if (c === "$" && next === "(") {
      end("$(");
      i++;
      continue;
    }
    if (c === "&" || c === "|") {
      const two = next === c;
      end(two ? c + c : c);
      if (two) i++;
      continue;
    }
    if (c === ">" || c === "<") {
      push();
      words.push(c);
      continue;
    }
    cur = (cur ?? "") + c;
  }
  end("");
  return out;
}

// ---------------- 文字列で止めるもの ----------------

const SECRET_PATTERN = /sk-ant-(api|usr|oat)[0-9]*-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}/;
// 絶対パスの始まり（文字列の先頭、空白、引用符、= < > ( : | ; & ` の直後）。repo の中の agent-cloud/container/… には当てない
const ABS = "(?:^|[\\s'\"=<>(:|;&\\x60])";

const SECRET_WORDS = [
  [/sk-ant-|gh[pousr]_[A-Za-z0-9]|github_pat_/, "Commands that contain a token are blocked"],
  [new RegExp(ABS + "\\/tmp\\/agent-cloud"), "/tmp/agent-cloud cannot be read (it holds tokens)"],
  [new RegExp(ABS + "agent-cloud\\/(github|runs)\\b"), "/tmp/agent-cloud cannot be read (it holds tokens)"],
  [new RegExp(ABS + "\\/tmp\\/[^/\\s'\"]*[*?[]"), "Globs under /tmp are blocked (it holds tokens)"],
  [new RegExp(ABS + "\\/proc\\/[^\\s'\"]*environ"), "/proc/*/environ cannot be read (process environments hold secrets)"],
  [/hookspath/i, "Changing or overriding core.hooksPath is blocked"],
  [/GIT_CONFIG/, "Changing git settings through GIT_CONFIG_* is blocked (it can disable the hooks)"],
  [/AGENT_CLOUD_GUARD/, "Changing the guard settings is blocked"],
  [/(^|[\s;&|(`])(CLAUDECODE|T3CODE_THREAD_ID)=/, "Changing CLAUDECODE or T3CODE_THREAD_ID is blocked (the guard relies on them)"],
  [/\bunset\b[^\n;|&]*\b(CLAUDECODE|T3CODE_THREAD_ID)\b|(-u|--unset)[\s=]*(CLAUDECODE|T3CODE_THREAD_ID)\b|\bexport\s+-n\b[^\n;|&]*\b(CLAUDECODE|T3CODE_THREAD_ID)\b/, "Unsetting CLAUDECODE or T3CODE_THREAD_ID is blocked (the guard relies on them)"],
  [/\bcredential\s+fill\b|\bcredential-[a-z-]+(\.sh)?\s+get\b|\.git-credentials\b/, "Reading credentials from the git credential helper is blocked"],
  [/\bgh\s+auth\s+token\b|--show-token|\bgh\s+auth\s+status\b[^\n;|&]*\s-t\b/, "Showing the gh token is blocked"],
  [/OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|\$\{?(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN)\b/, "Reading token environment variables is blocked"],
  [/\.git\/config\b[^\n]*\[(alias|credential)|\[(alias|credential)[^\n]*\.git\/config/i, "Writing git alias or credential settings is blocked"],
];

// Codex と Antigravity CLI のログイン。どちらも node の持ち物の 600 で、コンテナの中のどのプロセスからも読める（docs/09）。
// 信用できない issue を読む run の Claude Code から外へ送らせないため、Claude Code には読ませない。
// HOME は hook の環境（claude から受け継ぐもので、Bash のコマンドからは変えられない）と、コンテナの /home/node の両方を見る
const HOMES = [...new Set([process.env.HOME, "/home/node"].filter((h) => typeof h === "string" && h.startsWith("/")).map((h) => h.replace(/(.)\/+$/, "$1")))];
const LOGINS = HOMES.flatMap((h) => [`${h}/.codex/auth.json`, `${h}/.t3/userdata/providers`]);
const LOGIN_REASON = "cannot be read (it holds the Codex or Antigravity CLI login)";
const under = (p, dir) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
const inLogin = (p) => LOGINS.some((l) => under(p, l));
const holdsLogin = (p) => LOGINS.some((l) => under(l, p));
const expandHome = (w) => w.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, HOMES[0]);
// コマンドが HOME を指すか。cd だけは HOME に移る
const HOME_REF = /~|\$\{?HOME\b|\/home\/|homedir|expanduser|Path\.home|(^|[\s;&|(])(cd|pushd)\s*($|[;&|)\n])/;

function checkLoginWords(texts, segs, cwd) {
  for (const text of texts) {
    if (!HOME_REF.test(text) && !HOMES.some((h) => text.includes(h))) continue;
    if (/\.codex\b/.test(text) && /\bauth\.json\b/.test(text)) block(`~/.codex/auth.json ${LOGIN_REASON}`);
    if (/\.t3\b/.test(text) && /\bproviders\b/.test(text)) block(`~/.t3/userdata/providers ${LOGIN_REASON}`);
  }
  for (const seg of segs) {
    for (const w of seg.words) {
      const glob = w.search(/[*?[]/);
      if (glob === -1) {
        if (inLogin(resolve(cwd, expandHome(w)))) block(`${w} ${LOGIN_REASON}`);
        continue;
      }
      if (!w.includes("/")) continue;
      const dir = resolve(cwd, expandHome(w.slice(0, glob).replace(/[^/]*$/, "")));
      if (inLogin(dir) || holdsLogin(dir)) block(`Globs that can reach the Codex or Antigravity CLI login are blocked (${w})`);
    }
  }
}

const PROTECTED_WORDS = /\/opt\/agent-cloud|managed-settings|\/etc\/claude-code|\/etc\/gitconfig|\/usr\/local\/bin\/(gh|git|t3)\b/;
const WRITE_WORDS = /(^|[\s;&|])(rm|mv|cp|ln|chmod|chown|truncate|tee|install|dd|patch)\s|>|sed\s+(-[a-zA-Z]*i|--in-place)/;

const INTERPRETERS = new Set(["node", "bun", "deno", "python", "python3", "ruby", "perl", "php", "sh", "bash", "dash", "zsh", "awk"]);
const ENV_ACCESS = /process\.env|os\.environ|os\.getenv|\bgetenv\b|\bENV\[|\$ENV\{|Deno\.env|Bun\.env|import\.meta\.env/;
// / と /tmp を丸ごと読む、写す道具
const SWEEPERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "strings", "zip"]);
// 最後の operand が書き込み先のもの。読む側（最後より前）だけを見る
const COPIERS = new Set(["cp", "rsync", "scp"]);

// ---------------- git ----------------

function gitOut(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return "";
  }
}
const currentBranch = (cwd) => gitOut(cwd, ["symbolic-ref", "--short", "HEAD"]);

/** main、master、run の base、origin/HEAD が指すブランチ */
function protectedBranches(cwd, run) {
  const set = new Set(["main", "master"]);
  if (run?.base) set.add(run.base);
  const head = gitOut(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head) set.add(head.replace(/^origin\//, ""));
  return set;
}

/** cwd の repo の github のリモート（設定に書いた URL と、insteadOf を当てた後の URL の両方） */
function remoteRepos(cwd) {
  const out = new Set();
  const lines = gitOut(cwd, ["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"]).split("\n");
  for (const l of lines) {
    const url = l.slice(l.indexOf(" ") + 1);
    const r = githubRepoOf(url);
    if (r) out.add(r);
  }
  for (const l of gitOut(cwd, ["remote", "-v"]).split("\n")) {
    const r = githubRepoOf(l.split(/\s+/)[1] ?? "");
    if (r) out.add(r);
  }
  return out;
}

const normalizeRef = (r) => r.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
/** git は長いオプションを省略して受け付ける（--no-verif など）。4文字以上で頭が一致すれば、そのオプションとみなす */
const isOpt = (name, full) => name === full || (name.length >= 4 && full.startsWith(name));

const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path", "--list-cmds", "--attr-source"]);
const PUSH_WITH_VALUE = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"]);
const GIT_BUILTINS = new Set(
  ("add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore checkout cherry cherry-pick clean clone " +
    "commit commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool fetch for-each-ref format-patch fsck " +
    "gc grep hash-object help init log ls-files ls-remote ls-tree merge merge-base mv name-rev notes pull push range-diff rebase reflog " +
    "remote repack replace reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref sparse-checkout stash status " +
    "submodule switch symbolic-ref tag update-index update-ref var verify-commit version whatchanged worktree write-tree").split(" "),
);

function checkPush(args, cwd, sep, ctx) {
  if (sep === "$(" || sep === "`") block("Pushes with command substitution are blocked. Write the branch name literally");
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const name = a.split("=")[0];
      if (PUSH_WITH_VALUE.has(name) && !a.includes("=")) {
        i++;
        continue;
      }
      if (["--force", "--force-with-lease", "--force-if-includes"].some((o) => isOpt(name, o))) block("Force pushes are blocked");
      if (isOpt(name, "--delete") || isOpt(name, "--prune")) block("Pushes that delete a remote branch are blocked");
      if (["--all", "--branches", "--mirror"].some((o) => isOpt(name, o))) block(`Pushes with ${name} are blocked (they would also push main)`);
      if (name.length >= 5 && "--no-verify".startsWith(name)) block("Pushes with --no-verify are blocked (the pre-push check cannot be skipped)");
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k];
        if (ch === "f") block("Force pushes are blocked");
        if (ch === "d") block("Pushes that delete a remote branch are blocked");
        if (ch === "o") {
          if (k === a.length - 1) i++;
          break;
        }
      }
      continue;
    }
    positional.push(a);
  }
  // run では、URL を直に書いた push の先も見る（リモートの名前の先は pre-push が見る）
  if (ctx.run && positional[0] && /[:/]/.test(positional[0])) {
    const r = githubRepoOf(positional[0]);
    if (r !== ctx.run.repo) block(`This run may push only to ${ctx.run.repo}`);
  }
  const protectedSet = protectedBranches(cwd, ctx.run);
  const refspecs = positional.slice(1);
  if (refspecs.length === 0) {
    const cur = currentBranch(cwd);
    if (cur && protectedSet.has(cur)) block(`This would push the current branch ${cur}. Switch to a working branch, then push`);
    return;
  }
  for (const spec of refspecs) {
    if (/[$`]/.test(spec)) block("Refspecs with variables or command substitution are blocked. Write the branch name literally");
    if (spec.startsWith("+")) block("Force pushes (+refspec) are blocked");
    if (spec.startsWith(":")) block("Pushes that delete a remote branch (:branch) are blocked");
    if (spec.includes("*")) block("Pushes with a wildcard refspec are blocked");
    const colon = spec.indexOf(":");
    let dst = colon === -1 ? spec : spec.slice(colon + 1);
    if (dst === "HEAD" || dst === "@") dst = currentBranch(cwd);
    dst = normalizeRef(dst);
    if (protectedSet.has(dst)) block(`Pushes to ${dst} are blocked. Push only to a working branch`);
  }
}

const COMMIT_WITH_VALUE = new Set(["--message", "--file", "--author", "--date", "--template", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--trailer", "--cleanup", "--pathspec-from-file"]);

function checkNoVerify(args, what, commit = false) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a.startsWith("--")) {
      const name = a.split("=")[0];
      if (name.length >= 5 && "--no-verify".startsWith(name)) block(`A ${what} with --no-verify is blocked (the hook checks cannot be skipped)`);
      if (COMMIT_WITH_VALUE.has(a)) i++;
      continue;
    }
    if (what === "commit" && commit && a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k];
        if (ch === "n") block("Commits with -n (--no-verify) are blocked (the pre-commit check cannot be skipped)");
        if ("mFCct".includes(ch)) {
          if (k === a.length - 1) i++;
          break;
        }
        if ("uS".includes(ch)) break;
      }
    }
  }
}

function checkGit(words, cwd, sep, ctx) {
  let i = 1;
  let dir = cwd;
  while (i < words.length && words[i].startsWith("-")) {
    const w = words[i];
    const name = w.split("=")[0];
    if (GIT_GLOBAL_WITH_VALUE.has(name) && !w.includes("=")) {
      const v = words[i + 1] ?? "";
      if (w === "-C") dir = resolve(dir, v);
      if ((w === "-c" || w === "--config-env") && /^(alias|credential)\./i.test(v)) block("Setting a git alias or credential on the command line is blocked");
      i += 2;
    } else {
      if (/^--config-env=(alias|credential)\./i.test(w)) block("Setting a git alias or credential on the command line is blocked");
      i++;
    }
  }
  const sub = words[i];
  const args = words.slice(i + 1);
  if (sub === undefined) return;
  if (sub === "push") {
    checkNoVerify(args, "push");
    checkPush(args, dir, sep, ctx);
  } else if (sub === "commit") checkNoVerify(args, "commit", true);
  else if (sub === "merge" || sub === "am" || sub === "rebase" || sub === "cherry-pick" || sub === "revert") checkNoVerify(args, "commit");
  else if (sub === "send-pack") block("git send-pack is blocked. Use git push");
  else if (sub === "credential" || sub.startsWith("credential-")) block("Reading credentials from the git credential helper is blocked");
  else if (sub === "config") {
    if (args.some((a) => /^(alias|credential|url|include|includeif)\./i.test(a))) block("Changing git alias, credential, url or include settings is blocked");
    if (args.includes("--system")) block("Changing git --system settings is blocked");
  } else if (!GIT_BUILTINS.has(sub) && !sub.startsWith("-")) {
    if (gitOut(dir, ["config", "--get", `alias.${sub}`]) !== "") block(`Using a git alias (${sub}) is blocked`);
  }
}

// ---------------- git のラッパー（/usr/local/bin/git） ----------------

const GIT_HOOKS = "/opt/agent-cloud/hooks";
// git-shim.sh の前に付くオプションと同じ。--exec-path と --list-cmds は値を = で付けるので、ここに入れない
const GIT_WRAPPER_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source"]);

function splitGit(words) {
  let i = 0;
  while (i < words.length && words[i].startsWith("-")) i += GIT_WRAPPER_WITH_VALUE.has(words[i]) ? 2 : 1;
  return { globals: words.slice(0, i), sub: words[i], rest: words.slice(i + 1) };
}

function realGit(globals, args, cwd) {
  try {
    return execFileSync("/usr/bin/git", [...globals, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return "";
  }
}

/**
 * pre-push を通らない push を止める。引数は "git" を除いたもの。alias は git と同じように展開して見る。
 * core.hooksPath は、引数の -c、環境変数の GIT_CONFIG_*、repo の設定を合わせて git が使う値を、本物の git に聞く
 */
export function checkGitWrapper(argv, cwd) {
  let words = argv;
  for (let n = 0; n < 10; n++) {
    const { globals, sub, rest } = splitGit(words);
    if (sub === undefined) return;
    if (sub === "send-pack" || sub === "http-push" || sub.startsWith("remote-")) block(`git ${sub} is blocked (it pushes without the pre-push check). Use git push`);
    if (sub === "push") {
      checkNoVerify(rest, "push");
      const hooks = realGit(globals, ["config", "--get", "core.hooksPath"], cwd);
      if (hooks !== GIT_HOOKS && realOrSelf(hooks) !== GIT_HOOKS) block("Pushes that change core.hooksPath are blocked (the pre-push check would not run). Leave core.hooksPath as it is");
      return;
    }
    if (GIT_BUILTINS.has(sub)) return;
    const alias = realGit(globals, ["config", "--get", `alias.${sub}`], cwd);
    if (alias === "") return;
    if (alias.startsWith("!")) {
      if (/push|send-pack|remote-|no-verify|hookspath/i.test(alias)) block("Git aliases that push through the shell are blocked. Run git push directly");
      return;
    }
    words = [...globals, ...segments(alias).flatMap((s) => s.words), ...rest];
  }
  block("Git aliases nested this deep are blocked");
}

// ---------------- t3 ----------------

// t3 のグローバルフラグで値を取るもの（t3 --help の GLOBAL FLAGS。--base-dir と --dev-url は隠しの開発用）。
// サブコマンドを探すとき、この次の語を飛ばす。飛ばし方を t3 の解釈に合わせ、途中にフラグが入っても本当のサブコマンドを見つける
const T3_GLOBAL_WITH_VALUE = new Set(["--completions", "--log-level", "--base-dir", "--dev-url"]);
// t3 の1段目で、コンテナの中の AI の作業に通す命令（t3 --help の SUBCOMMANDS から選んだ。auth と workflow は下を別に見る）。
// これ以外（pair、serve、app、up、connect、environment、service、install、update、uninstall、theme、trace、doctor、
// policy、triage、feedback、命令なしの t3、t3 <dir>、知らない命令）は止める。許可リストなので、将来の命令も既定で止まる。
// pair と serve と up と connect は、トークンや pairing の URL を作る・サーバーを起こすため、特に止める
const T3_TOP_ALLOW = new Set(["help", "thread", "project", "browser", "status"]);
// auth の下で、秘密を見せない読むだけ（t3 auth <group> --help で確認）。list 以外の auth（issue、create、approve、revoke）は止める
const T3_AUTH_READONLY = { session: "list", pairing: "list", "connect-device": "list" };
// workflow の下で、hook の秘密付き URL を見せる命令（t3 workflow --help）。外から run を起こせるので止める
const T3_WORKFLOW_BLOCK = new Set(["hooks"]);

/**
 * t3 の引数（"t3" を除いたもの）を見る。`t3 auth session issue`、`t3 auth pairing create`、`t3 pair` が作る
 * トークンや pairing の URL は、既定の scope で画面と同じ /ws を駆動できる。`t3 serve` や命令なしの `t3` はサーバーを起こす。
 * コンテナの中の AI には、thread や project など作業に要る命令と、読むだけの命令だけ通す。
 * 本人と Worker は、祖先が AI でないので通す（t3-shim.sh）
 */
export function checkT3(argv) {
  const pos = [];
  for (let i = 0; i < argv.length && pos.length < 3; i++) {
    const a = argv[i];
    if (a.startsWith("-")) {
      if (T3_GLOBAL_WITH_VALUE.has(a.split("=")[0]) && !a.includes("=")) i++;
      continue;
    }
    pos.push(a);
  }
  const [cmd, group, action] = pos;
  // 使い方と版の表示は通す。命令なしの t3（と flag だけ）はサーバーを起こすので止める
  if (cmd === undefined) {
    if (argv.some((a) => a === "--help" || a === "-h" || a === "--version" || a === "-v")) return;
    block("`t3` with no command starts the T3 Code server. The container's AI must not start the server; use `t3 --help` to see commands");
  }
  if (cmd === "auth") {
    if (action === undefined) return; // `t3 auth`、`t3 auth <group>`、--help は使い方の表示だけで無害
    if (T3_AUTH_READONLY[group] === action) return; // 秘密を見せない list は通す
    block(`t3 auth ${group} ${action} is blocked. The container's AI must not create or manage T3 Code sessions or pairing tokens (they would drive the server like the page). Only the read-only "list" is allowed; the owner issues tokens`);
  }
  if (cmd === "workflow") {
    if (T3_WORKFLOW_BLOCK.has(group)) block(`t3 workflow ${group} is blocked. It reveals the hook URLs with their secrets, which let anyone start workflow runs`);
    return; // ほかの workflow の命令（list、show、start など）は通す
  }
  if (T3_TOP_ALLOW.has(cmd)) return;
  block(`t3 ${cmd} is blocked. The container's AI may run only the commands it needs (help, thread, project, browser, status, workflow, and read-only auth lists); the owner runs the rest. It could mint a session or pairing token, start or reconfigure the server, or reach outside`);
}

// ---------------- gh ----------------

const GH_COMMANDS = new Set(
  ("agent-task alias api attestation auth browse cache co codespace completion config copilot extension ext gist gpg-key help issue label " +
    "org pr preview project release repo ruleset run search secret ssh-key status variable workflow version accessibility a11y licenses").split(" "),
);
// run で対象の repo 以外にも使ってよい、読むだけの gh のコマンド
const GH_READ = {
  pr: "view list diff checks status checkout co",
  issue: "view list status",
  repo: "view list clone set-default",
  release: "view list download",
  run: "view list watch download",
  workflow: "view list",
  label: "list",
  gist: "view list",
  cache: "list",
  ruleset: "view list check",
  auth: "status",
  config: "get list",
  secret: "list",
  variable: "list get",
  project: "view list field-list item-list",
  search: "*",
  status: "*",
  browse: "*",
  help: "*",
  version: "*",
  completion: "*",
};
const ghIsRead = (g, s) => {
  const r = GH_READ[g];
  return r === "*" || (r !== undefined && r.split(" ").includes(s));
};

const graphqlBlocked = new RegExp(
  "\\b(" +
    [
      "mergePullRequest", "enablePullRequestAutoMerge", "enqueuePullRequest", "updatePullRequestBranch", "createCommitOnBranch", "createRef", "updateRefs?", "deleteRef",
      "mergeBranch", "updateRepository", "archiveRepository", "unarchiveRepository", "transferRepository", "deleteRepository",
      "(create|update|delete)BranchProtectionRule", "(create|update|delete)RepositoryRuleset", "updateRepositoryWebCommitSignoffSetting",
      "(add|update|remove)RepositoryCollaborator", "updateTeamsRepository", "(create|update|delete)Environment",
    ].join("|") +
    ")\\b",
);
// gh api の非 GET で止めるパス（ref の書き換えと repo の設定）
const API_REF = /(^|\/)git\/refs?\b|\/merges\b|\/merge-upstream\b|\/pulls\/\d+\/merge\b|\/contents(\/|$)|\/branches(\/|$)|\/git\/(commits|trees|blobs|tags)\b/;
const API_SETTINGS =
  /^\/?repos\/[^/]+\/[^/?]+\/?(\?.*)?$|\/(collaborators|hooks|rulesets|secrets|environments|actions\/permissions|actions\/variables|actions\/runners|keys|invitations|transfer|topics|vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting|pages|teams|properties|autolinks|dependabot|codespaces|interaction-limits|lfs|rename|immutable-releases|code-scanning\/default-setup)\b|^\/?orgs\//;

function apiMethod(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-X" || a === "--method") return (args[i + 1] ?? "").toUpperCase();
    if (a.startsWith("-X") && a.length > 2) return a.slice(2).toUpperCase();
    if (a.startsWith("--method=")) return a.slice(9).toUpperCase();
  }
  return args.some((a) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a) || /^-[fF].+/.test(a)) ? "POST" : "GET";
}

/** gh api のパス（オプションの値を飛ばした最初の引数） */
function apiPath(args) {
  const withValue = new Set(["-X", "--method", "-f", "-F", "--field", "--raw-field", "-H", "--header", "--input", "-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache"]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (withValue.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a;
  }
  return "";
}

const LABEL_REASON = "A run cannot label issues or pull requests (a label could start another run). Continue without labels";
// gh issue と gh pr の create、edit の、値を取らない短いオプション（-d 下書き、-e エディタ、-f 題と本文を埋める、-w ブラウザ）
const GH_SHORT_FLAGS = "defw";
// 同じコマンドの、値を取る長いオプション。値が「--label」でも、オプションとして読まない
const GH_LONG_WITH_VALUE = new Set(
  ("--title --body --body-file --assignee --add-assignee --remove-assignee --milestone --project --add-project --remove-project --template --recover --base --head " +
    "--reviewer --add-reviewer --remove-reviewer --remove-label").split(" "),
);

/** gh issue と gh pr の create、edit に、ラベルを付けるオプション（--label、-l、--add-label）があるか */
function addsLabel(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (a.startsWith("--")) {
      if (/^--(add-)?label(=|$)/.test(a)) return true;
      if (GH_LONG_WITH_VALUE.has(a)) i++;
      continue;
    }
    if (!a.startsWith("-") || a.length < 2) continue;
    // 短いオプションのまとめ書き（-dl bug）。値を取る文字の後ろは値
    let k = 1;
    while (k < a.length && GH_SHORT_FLAGS.includes(a[k])) k++;
    if (a[k] === "l") return true;
    if (k === a.length - 1) i++;
  }
  return false;
}

/** gh api の項目（-f、-F、--field、--raw-field）の名前と、--input の値 */
function apiFields(args) {
  const keys = [];
  const inputs = [];
  for (let i = 0; i < args.length; i++) {
    const m = /^(-f|-F|--field|--raw-field|--input)(?:=(.*))?$/s.exec(args[i]);
    const value = m ? m[2] ?? args[++i] ?? "" : /^-[fF]./.test(args[i]) ? args[i].slice(2) : null;
    if (value === null) continue;
    if (m?.[1] === "--input") inputs.push(value);
    else keys.push(value.split("=")[0]);
  }
  return { keys, inputs };
}

/** run で、issue と PR にラベルを付ける gh の操作を止める。付いているラベルの名前を替える操作も同じに扱う。外すのと読むのは通す */
function checkLabels(g, s, args, path, method, cwd) {
  if ((g === "issue" || g === "pr") && ["create", "new", "edit"].includes(s) && addsLabel(args.slice(2))) block(LABEL_REASON);
  if (g === "label" && s === "edit" && args.some((a) => /^(--name(=|$)|-n)/.test(a))) block(LABEL_REASON);
  if (g !== "api" || method === "GET" || method === "DELETE") return;
  if (/\/issues\/\d+\/labels\b/i.test(path) || /^\/?repos\/[^/]+\/[^/]+\/labels\/./i.test(path) || /[?&]labels\b/i.test(path)) block(LABEL_REASON);
  if (!/\/issues(\/\d+)?\/?(\?|$)/i.test(path)) return;
  const { keys, inputs } = apiFields(args.slice(1));
  if (keys.some((k) => /^labels\b/i.test(k))) block(LABEL_REASON);
  for (const f of inputs) {
    let body;
    try {
      if (f === "-" || /^\/(dev|proc)\//.test(f)) throw new Error("standard input is not read (nothing would be left for gh)");
      body = JSON.parse(readFileSync(resolve(cwd, f), "utf8"));
    } catch {
      block("A run cannot create or edit issues through the API with --input, because its contents cannot be checked. Use -f title=… -f body=…");
    }
    if (body && typeof body === "object" && "labels" in body) block(LABEL_REASON);
  }
}

/** gh の本文（--body、-b、--body-file、-F）にトークンがあれば止める */
function checkBody(args, cwd) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let text = null;
    if (a === "--body" || a === "-b") text = args[i + 1] ?? "";
    else if (a.startsWith("--body=")) text = a.slice(7);
    let f = null;
    if (a === "--body-file" || a === "-F") f = args[i + 1];
    else if (a.startsWith("--body-file=")) f = a.slice(12);
    if (f && f !== "-") {
      try {
        text = readFileSync(resolve(cwd, f), "utf8");
      } catch {}
    }
    if (text !== null && SECRET_PATTERN.test(text)) block("The body contains something that looks like a token. Remove it");
  }
}

/**
 * gh の引数（"gh" を除いたもの）を見る。ctx は { cwd, run, ghRepo }。
 * run は { repo } か null。ghRepo は環境変数 GH_REPO の値
 */
export function checkGhArgs(words, ctx) {
  const cwd = ctx.cwd;
  // -R / --repo は位置を問わず外し、行き先として覚える
  const args = [];
  let explicit = null;
  for (let i = 0; i < words.length; i++) {
    const a = words[i];
    if (a === "-R" || a === "--repo") {
      explicit = words[i + 1] ?? "";
      i++;
      continue;
    }
    if (a.startsWith("--repo=")) {
      explicit = a.slice(7);
      continue;
    }
    if (a.startsWith("-R") && a.length > 2) {
      explicit = a.slice(2);
      continue;
    }
    args.push(a);
  }
  const [g, s] = args;
  if (g === undefined || g.startsWith("-")) return;
  if (!GH_COMMANDS.has(g)) block(`gh extensions and aliases (gh ${g}) are blocked (they would inherit the token)`);
  if (g === "auth" && s !== "status") block(`gh auth ${s ?? ""} is blocked (it can expose the token)`);
  if (g === "auth" && args.some((a) => a === "-t" || a === "--show-token" || /^-[a-z]*t/.test(a))) block("Showing the gh token is blocked");
  if ((g === "alias" || g === "extension" || g === "ext") && !["list", "ls"].includes(s)) block(`gh ${g} ${s ?? ""} is blocked (it can create commands that inherit the token)`);
  if (g === "config" && s === "set") block("gh config set is blocked (a pager or editor would inherit the token)");
  if (g === "pr" && s === "merge") block("Merging pull requests is blocked. The owner merges on GitHub");
  if (g === "pr" && s === "review" && args.some((a) => a === "--approve" || /^-[a-zA-Z]*a/.test(a) && !a.startsWith("--"))) block("Approving pull requests is blocked");
  if (g === "repo" && ["edit", "delete", "rename", "archive", "unarchive", "sync", "deploy-key", "autolink"].includes(s) && !(["deploy-key", "autolink"].includes(s) && args[2] === "list")) {
    block(`gh repo ${s} is blocked (it changes repository settings or refs)`);
  }
  if ((g === "secret" || g === "variable") && !["list", "get"].includes(s)) block(`gh ${g} ${s ?? ""} is blocked (it changes repository settings)`);
  if (g === "ruleset" && !["view", "list", "check", "ls"].includes(s)) block(`gh ruleset ${s ?? ""} is blocked`);
  if ((g === "ssh-key" || g === "gpg-key") && !["list", "ls"].includes(s)) block(`gh ${g} ${s ?? ""} is blocked`);
  if (g === "org" && !["list", "ls"].includes(s)) block(`gh org ${s ?? ""} is blocked`);
  if ((g === "pr" || g === "issue") && ["create", "comment", "edit", "review"].includes(s)) checkBody(args, cwd);

  let method = "GET";
  let path = "";
  if (g === "api") {
    const rest = args.slice(1);
    method = apiMethod(rest);
    // https://api.github.com/repos/… の形も repos/… として見る
    path = apiPath(rest).replace(/^https?:\/\/[^/]+\//, "").replace(/^api\/v3\//, "");
    const joined = rest.join(" ");
    if (path === "graphql") {
      if (rest.some((a) => a === "--input" || a.startsWith("--input="))) block("Sending graphql from a file is blocked, because its contents cannot be checked");
      if (rest.some((a) => /=@/.test(a))) block("Reading a graphql query from a file is blocked, because its contents cannot be checked");
      if (graphqlBlocked.test(joined)) block("Merging, changing refs and changing repository settings through graphql are blocked");
      if (/\b(addPullRequestReview|submitPullRequestReview)\b/.test(joined) && /APPROVE/.test(joined)) block("Approving pull requests is blocked");
    } else if (method !== "GET") {
      if (API_REF.test(path)) block("Changing branches or files through the GitHub API (git/refs, contents, branches, merge) is blocked. Use git push");
      if (/\/pulls\/\d+\/reviews\b/.test(path) && /APPROVE/i.test(joined)) block("Approving pull requests is blocked");
      if (API_SETTINGS.test(path)) block("Changing repository settings through the GitHub API is blocked");
    }
  }

  // run では、書き込みの先が対象の repo でなければ止める
  if (!ctx.run) return;
  checkLabels(g, s, args, path, method, cwd);
  const runRepo = ctx.run.repo;
  let write;
  if (g === "api") write = path === "graphql" ? /\bmutation\b/.test(args.join(" ")) : method !== "GET";
  else write = !ghIsRead(g, s);
  if (!write) return;
  const deny = (what) => block(`This run may write only to ${runRepo} (${what})`);
  if (g === "api") {
    if (path === "graphql") deny("the target of a graphql mutation cannot be checked");
    const m = /^\/?repos\/([^/]+)\/([^/?]+)/.exec(path);
    if (!m) deny(`gh api ${path}`);
    if (`${m[1]}/${m[2]}`.toLowerCase() !== runRepo) deny(`${m[1]}/${m[2]}`);
    return;
  }
  if (g === "repo" && ["create", "fork"].includes(s)) deny(`gh repo ${s}`);
  if (g === "gist") deny("gist");
  const targets = new Set();
  if (explicit !== null) targets.add(repoOf(explicit) ?? explicit);
  else if (ctx.ghRepo) targets.add(repoOf(ctx.ghRepo) ?? ctx.ghRepo);
  // gh pr view <URL> のように、3つ目に PR や issue の URL を渡す形（本文の中の URL は行き先ではないので見ない）
  const urlArg = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/.exec(args[2] ?? "");
  if (urlArg) targets.add(`${urlArg[1]}/${urlArg[2]}`.replace(/\.git$/, "").toLowerCase());
  if (explicit === null && !ctx.ghRepo) {
    const remotes = remoteRepos(cwd);
    if (remotes.size === 0) deny("the current directory has no GitHub remote. Give the target with -R");
    for (const r of remotes) targets.add(r);
  }
  for (const t of targets) if (t !== runRepo) deny(t);
}

// ---------------- コマンド ----------------

/** 実行されるコマンドの名前まで、前に付いた代入とラッパーを飛ばす。代入した値も返す */
function commandWords(words) {
  let i = 0;
  let viaXargs = false;
  const assigns = {};
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
      const w = words[i];
      assigns[w.slice(0, w.indexOf("="))] = w.slice(w.indexOf("=") + 1);
      i++;
    }
    const w = words[i];
    if (w === undefined) return { words: [], wrapperEnv: false, viaXargs, assigns };
    const name = basename(w);
    if (["sudo", "command", "exec", "nohup", "time", "nice", "stdbuf", "timeout", "watch", "setsid", "chronic", "unbuffer"].includes(name)) {
      i++;
      while (i < words.length && words[i].startsWith("-")) i++;
      if (name === "timeout" && i < words.length) i++;
      continue;
    }
    if (name === "xargs") {
      viaXargs = true;
      i++;
      while (i < words.length && words[i].startsWith("-")) {
        if (/^-[IdEeLlnPsa]$/.test(words[i]) || /^--(replace|delimiter|eof|max-lines|max-args|max-procs|max-chars|arg-file)$/.test(words[i])) i++;
        i++;
      }
      continue;
    }
    if (name === "env") {
      let j = i + 1;
      while (j < words.length && (words[j].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j]))) {
        if (words[j] === "-i" || words[j] === "--ignore-environment" || words[j] === "-") block("Clearing the environment with env -i is blocked (it would drop the git hook settings)");
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j])) assigns[words[j].slice(0, words[j].indexOf("="))] = words[j].slice(words[j].indexOf("=") + 1);
        if (words[j] === "-u" || words[j] === "--unset" || words[j] === "-C" || words[j] === "--chdir" || words[j] === "-S" || words[j] === "--split-string") j++;
        j++;
      }
      if (j >= words.length || words[j] === ">") return { words: words.slice(i), wrapperEnv: true, viaXargs, assigns };
      i = j;
      continue;
    }
    return { words: words.slice(i), wrapperEnv: false, viaXargs, assigns };
  }
}

function checkSegment(seg, ctx, depth) {
  const { words, wrapperEnv, viaXargs, assigns } = commandWords(seg.words);
  if (words.length === 0) return;
  const cwd = ctx.cwd;
  const name = basename(words[0]);
  if (viaXargs && (name === "git" || name === "gh")) block(`Running ${name} through xargs is blocked. Write the arguments literally`);
  const args = words.slice(1).filter((w) => w !== ">" && w !== "<");
  const operands = args.filter((a) => !a.startsWith("-"));
  if (wrapperEnv || (name === "env" && operands.length === 0)) block("Listing environment variables (env) is blocked");
  if (name === "printenv" && operands.length === 0) block("Listing environment variables (printenv) is blocked");
  if (name === "printenv" && operands.some((o) => /TOKEN|SECRET|KEY|PASS/i.test(o))) block("Reading token environment variables is blocked");
  if ((name === "export" || name === "declare" || name === "typeset") && (args.length === 0 || args.every((a) => /^-[px]+$/.test(a)))) {
    block(`Listing environment variables (${name}) is blocked`);
  }
  if (name === "set" && args.length === 0) block("Listing environment variables (set) is blocked");
  if (name === "compgen" && (args.includes("-v") || args.includes("-e"))) block("Listing environment variables (compgen) is blocked");
  if (INTERPRETERS.has(name) && ENV_ACCESS.test(args.join(" "))) block("Reading environment variables from a script is blocked (they hold secrets)");
  if (/^git-credential-/.test(name)) block("Reading credentials from the git credential helper is blocked");
  const sweep = (list) => {
    for (const o of list) {
      if (/^\/(tmp\/?|proc\/?)?$/.test(o)) block(`Reading all of / or /tmp with ${name} is blocked (it holds tokens)`);
      if (holdsLogin(resolve(cwd, expandHome(o)))) block(`Reading all of ${o} with ${name} is blocked (it holds the Codex or Antigravity CLI login)`);
    }
  };
  if (SWEEPERS.has(name)) sweep(operands);
  if (COPIERS.has(name)) sweep(operands.slice(0, -1));
  // tar は作るとき（-c、--create）だけ、読む側を見る。-C の先は展開の行き先
  if (name === "tar" && args.some((a) => a === "--create" || /^-?[a-zA-Z]*c[a-zA-Z]*$/.test(a) && !a.startsWith("--"))) sweep(args.filter((a, k) => !a.startsWith("-") && args[k - 1] !== "-C" && args[k - 1] !== "-f"));
  if (name === "git") checkGit(words, cwd, seg.sep, ctx);
  else if (name === "t3") checkT3(words.slice(1));
  else if (name === "gh") checkGhArgs(words.slice(1), { cwd, run: ctx.run, ghRepo: assigns.GH_REPO ?? ctx.ghRepo });
  else if (["sh", "bash", "dash", "zsh"].includes(name) && depth < 3) {
    const c = words.findIndex((w, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
    if (c !== -1 && words[c + 1] !== undefined) checkCommand(words[c + 1], ctx, depth + 1);
  } else if (name === "eval" && depth < 3) checkCommand(words.slice(1).join(" "), ctx, depth + 1);
  else if (name === "find") {
    for (let k = 1; k < words.length; k++) {
      if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[k])) continue;
      let e = k + 1;
      while (e < words.length && words[e] !== ";" && words[e] !== "+") e++;
      checkSegment({ words: words.slice(k + 1, e), sep: seg.sep }, ctx, depth + 1);
      k = e;
    }
  }
}

export function checkCommand(cmd, ctx, depth = 0) {
  const segs = segments(cmd);
  // 引用符を外した形（/tmp/agent-cl''oud など）にも当てる
  const stripped = segs.map((s) => s.words.join(" ")).join("\n");
  for (const text of [cmd, stripped]) for (const [re, reason] of SECRET_WORDS) if (re.test(text)) block(reason);
  checkLoginWords([cmd, stripped], segs, ctx.cwd);
  if (PROTECTED_WORDS.test(cmd) && WRITE_WORDS.test(cmd)) block("/opt/agent-cloud, /etc/claude-code, /etc/gitconfig and the gh and git wrappers cannot be changed");
  for (const seg of segs) checkSegment(seg, ctx, depth);
}

// ---------------- ファイルの道具 ----------------

const SECRET_PATH = /^\/tmp\/agent-cloud(\/|$)|^\/proc\/.*environ$|\/environ$|^\/proc\/[^/]+\/root(\/|$)/;
const PROTECTED_WRITE_PATH = /^\/opt\/agent-cloud(\/|$)|^\/etc\/claude-code(\/|$)|^\/etc\/gitconfig$|^\/usr\/(local\/)?bin\/(gh|git|t3)$|(^|\/)\.git-credentials$/;

function realOrSelf(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function checkFileTool(tool, input, cwd) {
  const paths = [input.file_path, input.path, input.notebook_path].filter((x) => typeof x === "string" && x !== "");
  if (tool === "Glob" && typeof input.pattern === "string" && /^[/~]/.test(input.pattern)) paths.push(input.pattern.replace(/[*?[{].*$/, "") || "/");
  if (tool === "Grep" && typeof input.path !== "string") paths.push(cwd);
  for (const raw of paths) {
    const p = resolve(cwd, expandHome(raw));
    for (const q of [p, realOrSelf(p)]) {
      if (SECRET_PATH.test(q)) block(`${raw} cannot be read (it holds secrets)`);
      if (inLogin(q)) block(`${raw} ${LOGIN_REASON}`);
      if ((tool === "Grep" || tool === "Glob") && /^\/(tmp|proc)?\/?$/.test(q)) block(`Searching all of ${q} with ${tool} is blocked (it holds tokens)`);
      if (tool === "Grep" && holdsLogin(q)) block(`Searching all of ${q} with Grep is blocked (it holds the Codex or Antigravity CLI login)`);
    }
    if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
      if (PROTECTED_WRITE_PATH.test(p) || PROTECTED_WRITE_PATH.test(realOrSelf(p))) block(`${p} cannot be changed`);
    }
  }
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) {
    const p = typeof input.file_path === "string" ? resolve(cwd, input.file_path) : "";
    const body = [input.content, input.new_string, input.new_source, ...(Array.isArray(input.edits) ? input.edits.map((e) => e?.new_string) : [])]
      .filter((x) => typeof x === "string")
      .join("\n");
    if (/hookspath/i.test(body)) block("Edits that write core.hooksPath are blocked");
    if (/GIT_CONFIG_(COUNT|KEY|VALUE|PARAMETERS|GLOBAL|SYSTEM|NOSYSTEM)/.test(body)) block("Edits that write GIT_CONFIG_* are blocked (it can disable the hooks)");
    if (/(^|\/)(\.git\/config|\.gitconfig|config\.worktree)$/.test(p) && /\[(alias|credential|url|include)/i.test(body)) block("Edits that write git alias, credential, url or include settings are blocked");
  }
}

// ---------------- t3 の MCP の道具 ----------------

// run のスレッドで使ってよい道具。読むだけのものと、PR とコメントまで
const MCP_RUN_ALLOW = new Set([
  "pull_request_create", "pull_request_update", "link_pull_request", "link_pull_requests", "link_issue", "comment_on_issue",
  "pull_request_read", "pull_request_list", "read_pull_request_guide", "ci_logs", "read_issue", "list_issues", "list_thread_issues", "list_thread_pull_requests",
  "orchestrator_capabilities", "task_status", "list_scheduled_tasks", "device_list", "preview_status",
  "t3_thread_list", "t3_thread_read", "t3_thread_search", "t3_thread_configuration", "t3_thread_transfers", "t3_thread_wait", "t3_background_wait",
  "t3_project_list", "t3_project_read", "t3_worktree_list", "t3_worktree_status", "t3_environment_links", "t3_environment_read", "t3_mcp_servers_read",
  "t3_pending_request_list", "t3_pending_request_read", "t3_preview_list", "t3_queue_list", "t3_queue_read", "t3_theme_read",
]);
// どのスレッドでも止める道具
const MCP_BLOCK = {
  pull_request_merge: "Merging pull requests is blocked. The owner merges on GitHub",
  t3_mcp_server_update: "Changing T3 Code's MCP server settings is blocked",
  t3_environment_preferences_update: "Changing T3 Code's environment settings is blocked",
};

/** 引数の中の文字列を全部集める */
function strings(v, out = []) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

function checkMcp(name, input, ctx) {
  if (MCP_BLOCK[name]) block(MCP_BLOCK[name]);
  if (name === "pull_request_review" && /approv/i.test(String(input.verdict ?? input.event ?? ""))) block("Approving pull requests is blocked");
  if (name === "pull_request_create" && typeof input.head === "string" && input.head) {
    // t3 は head のブランチを自分で push する。t3 のプロセスの push は git の hook では Claude Code の作業と見分けられないので、ここで止める
    const head = normalizeRef(input.head.replace(/^origin\//, ""));
    if (protectedBranches(ctx.cwd, ctx.run).has(head)) block(`Pull requests with ${head} as the head are blocked (T3 Code would push ${head})`);
  }
  if (!ctx.run) return;
  if (!MCP_RUN_ALLOW.has(name)) block(`A run cannot use the T3 Code tool ${name}. It can use only tools that read, create or update pull requests, and comment on or link issues`);
  if ([input.labels, input.addLabels].some((v) => v != null && v.length !== 0)) block(LABEL_REASON);
  const runRepo = ctx.run.repo;
  if (typeof input.repository === "string" && input.repository && repoOf(input.repository) !== runRepo) block(`This run may work only on ${runRepo} (${input.repository})`);
  if (input.projectId !== undefined && name !== "t3_project_read") block("A run cannot set projectId. Leave it out to use the repository of this thread");
  for (const s of strings(input)) {
    for (const m of s.matchAll(/github\.com[/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)/g)) {
      const r = `${m[1]}/${m[2]}`.replace(/\.git$/, "").toLowerCase();
      if (r !== runRepo) block(`This run may work only on ${runRepo} (${r})`);
    }
  }
}

// ---------------- Codex の PreToolUse の hook（/etc/codex/requirements.toml） ----------------

/**
 * Codex は MCP の道具を mcp__<サーバの名前の英数字と _ 以外を _ に替えたもの>__<道具> と名付ける。
 * t3 のサーバ（t3-code、t3-code-direct）の道具だけを、Claude Code と同じ決まりで見る。Codex は run に使わない
 */
export function checkCodexTool(input) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(input.tool_name ?? ""));
  if (!m || !m[1].startsWith("t3_code")) return;
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  checkMcp(m[2], input.tool_input ?? {}, { cwd, run: null });
}

// ---------------- 入口 ----------------

/** hook の入力を見る。env は hook のプロセスの環境変数（テストで差し替える） */
export function check(input, env = process.env) {
  const tool = String(input.tool_name ?? "");
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const ti = input.tool_input ?? {};
  const ctx = { cwd, run: readRun(env.T3CODE_THREAD_ID), ghRepo: env.GH_REPO ?? "" };
  if (tool === "Bash") {
    if (typeof ti.command === "string") checkCommand(ti.command, ctx);
    return;
  }
  if (tool.startsWith(MCP_PREFIX)) return checkMcp(tool.slice(MCP_PREFIX.length), ti, ctx);
  checkFileTool(tool, ti, cwd);
}

const PREFIX = "Blocked by the action app guard: ";

function wrapperMode(run) {
  try {
    run();
    process.exit(0);
  } catch (e) {
    process.stderr.write(e instanceof Block ? `${PREFIX}${e.message}\n` : `action app guard: blocked because the check failed (${e instanceof Error ? e.message : String(e)})\n`);
    process.exit(2);
  }
}

function main() {
  // gh のラッパーから: node guard.mjs gh <引数…>。run の repo はラッパーが AGENT_CLOUD_GH_RUN_REPO に入れて渡す
  if (process.argv[2] === "gh") {
    const repo = process.env.AGENT_CLOUD_GH_RUN_REPO ?? "";
    wrapperMode(() => checkGhArgs(process.argv.slice(3), { cwd: process.cwd(), run: repo ? { repo: repo.toLowerCase(), base: "" } : null, ghRepo: process.env.GH_REPO ?? "" }));
  }
  if (process.argv[2] === "git") wrapperMode(() => checkGitWrapper(process.argv.slice(3), process.cwd()));
  // t3 のラッパーから: node guard.mjs t3 <引数…>。コンテナの中の AI のときだけ呼ばれる
  if (process.argv[2] === "t3") wrapperMode(() => checkT3(process.argv.slice(3)));
  // Codex の PreToolUse の hook から: node guard.mjs codex。入力は Codex の hook の JSON（標準入力）
  if (process.argv[2] === "codex") wrapperMode(() => checkCodexTool(JSON.parse(readFileSync(0, "utf8"))));
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    process.stderr.write("action app guard: blocked because the hook input could not be read\n");
    process.exit(2);
  }
  try {
    check(input);
  } catch (e) {
    if (e instanceof Block) {
      process.stderr.write(`${PREFIX}${e.message}\n`);
      process.exit(2);
    }
    process.stderr.write(`action app guard: blocked because the check failed (${e instanceof Error ? e.message : String(e)})\n`);
    process.exit(2);
  }
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
