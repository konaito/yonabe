// GitHub のトークンと repo をコンテナの中で扱う台本。Worker の Durable Object が exec で呼ぶ。
//   node github.mjs apply               AGENT_CLOUD_GITHUB（JSON）の目印を置く。中身は毎回、丸ごと入れ替える。空なら全部消える。
//                                       トークンの値はコンテナに来ない。目印は Worker が本物に替える（lib/egress.ts、docs/03）
//   node github.mjs open <owner/repo>   無ければ clone、あれば取り込み、t3 のプロジェクトに足す。何度呼んでも同じ結果になる
//
// 置き場（/tmp。退避に入らず、コンテナを止めると消える）
//   tokens/<owner>   その owner の repo に使う目印。tokens/_any はそれ以外の全部の owner に使うもの
//   default          t3 の PR ボタンなど、owner が分からないときに使う目印
//   gitconfig        コミットの名前とメール。/etc/gitconfig の include.path が読む
// git の設定、リモート URL、引数にはトークンを入れない。git は git-credential-agent-cloud.sh、gh は gh-shim.sh が毎回読む
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { hasChanges, repoGit } from "./repo-git.mjs";
import { projectOf } from "./state.mjs";

const HOME = process.env.AGENT_CLOUD_HOME ?? "/home/node";
const DIR = `${process.env.AGENT_CLOUD_RUN ?? "/tmp/agent-cloud"}/github`;
const OWNER = /^[a-z0-9][a-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

const run = (cmd, args, timeout = 60_000) => execFileSync(cmd, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME } }).trim();

/** { default: 鍵の名前, tokens: [{ owner: "octocat" か null, token, name, email }] } */
function apply(input) {
  const next = `${DIR}.next`;
  const old = `${DIR}.old`;
  for (const d of [next, old]) rmSync(d, { recursive: true, force: true });
  if (input.tokens.length) {
    mkdirSync(`${next}/tokens`, { recursive: true, mode: 0o700 });
    const main = input.tokens.find((t) => (t.owner ?? null) === (input.default ?? null)) ?? input.tokens[0];
    writeFileSync(`${next}/default`, main.token, { mode: 0o600 });
    const set = (file, k, v) => run("git", ["config", "-f", `${next}/${file}`, k, v]);
    set("gitconfig", "user.name", main.name);
    set("gitconfig", "user.email", main.email);
    for (const t of input.tokens) {
      const file = t.owner === null ? "_any" : t.owner.toLowerCase();
      if (t.owner !== null && !OWNER.test(file)) throw new Error("the owner is not valid");
      writeFileSync(`${next}/tokens/${file}`, t.token, { mode: 0o600 });
      if (t.owner === null) continue;
      // リモートがその owner の repo では、そのトークンの持ち主の名前でコミットする
      set(`id-${file}`, "user.name", t.name);
      set(`id-${file}`, "user.email", t.email);
      set("gitconfig", `includeIf.hasconfig:remote.*.url:https://github.com/${t.owner}/**.path`, `${DIR}/id-${file}`);
    }
  }
  if (existsSync(DIR)) renameSync(DIR, old);
  if (existsSync(next)) renameSync(next, DIR);
  rmSync(old, { recursive: true, force: true });
  return { tokens: input.tokens.length };
}

function open(full) {
  if (!REPO.test(full ?? "")) throw new Error("the repository is not valid");
  const path = `${HOME}/work/${full}`;
  let cloned = false;
  if (!existsSync(`${path}/.git`)) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.clone`;
    rmSync(tmp, { recursive: true, force: true });
    repoGit()(["clone", "--quiet", "--template=/usr/share/git-core/templates", `https://github.com/${full}.git`, tmp], 280_000);
    renameSync(tmp, path);
    cloned = true;
  } else {
    const git = repoGit(["-C", path]);
    git(["fetch", "--quiet", "--prune", "--no-recurse-submodules", "origin"], 280_000);
    // 手元の作業は動かさない。変更が無く、早送りできるときだけ進める。filter（git-lfs など）を使う repo は、止めたまま進めると中身が変わるので進めない
    if (!git.filters && !hasChanges(path, git)) {
      try {
        git(["merge", "--quiet", "--ff-only", "--no-verify-signatures", "@{upstream}"]);
      } catch {}
    }
  }
  let added = false;
  if (!projectOf(path)) {
    run("t3", ["project", "add", path, "--title", full], 60_000);
    added = true;
  }
  return { path, cloned, added };
}

const [cmd, arg] = process.argv.slice(2);
process.umask(0o077);
try {
  let r;
  if (cmd === "apply") {
    const input = process.env.AGENT_CLOUD_GITHUB;
    // ~/.gitconfig の trace2.envVars は、git が受け継いだ環境変数の値をファイルに書き出す
    delete process.env.AGENT_CLOUD_GITHUB;
    r = apply(JSON.parse(input ?? "null") ?? { tokens: [] });
  }
  else if (cmd === "open") {
    process.umask(0o022);
    r = open(arg);
  } else throw new Error(`unknown command: ${cmd}`);
  process.stdout.write(JSON.stringify(r) + "\n");
} catch (e) {
  process.stderr.write(`${String(e?.stderr || e?.message || e).trim()}\n`);
  process.exit(1);
}
