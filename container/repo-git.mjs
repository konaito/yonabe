// Worker が repo の中で git を流すときの部品（github.mjs の open、state.mjs の prune と left が使う）。
// repo の .git/config と ~/.gitconfig は会話が書き換えられる。git には repo の設定を読まない方法が無いので、
// 外の命令を起こす設定を、repo の設定より強い環境変数（GIT_CONFIG_*）で1つずつ打ち消す（docs/03）。
// ここに漏れがあっても、仕込みは会話と同じ権限でしか動かない（lib/exec-caps.ts）
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const HOME = process.env.AGENT_CLOUD_HOME ?? "/home/node";
const OFF = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.alternateRefsCommand", ":"],
  // 空の値は、ここまでに読んだ helper の一覧を消す
  ["credential.helper", ""],
  ["credential.https://github.com.helper", "/opt/agent-cloud/git-credential-agent-cloud.sh"],
  ["fetch.recurseSubmodules", "false"],
  ["submodule.recurse", "false"],
  ["maintenance.auto", "false"],
  ["merge.verifySignatures", "false"],
];
// 空の GIT_ASKPASS は core.askPass と SSH_ASKPASS より先に見られ、何も起こさない。https だけにすると、ssh、ext::、file:// と、
// 設定の vcs で選ぶ git-remote-* が動かない
const ENV = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GIT_ALLOW_PROTOCOL: "https" };

const exec = (args, config, timeout) => {
  const env = { ...process.env, HOME, ...ENV, GIT_CONFIG_COUNT: String(config.length) };
  config.forEach(([k, v], i) => Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: k, [`GIT_CONFIG_VALUE_${i}`]: v }));
  return execFileSync("git", args, { encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env }).trim();
};

/** at で読める filter の名前。名前は自由に付けられるので、読んでから打ち消す */
function filtersOf(at) {
  try {
    const keys = exec([...at, "config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], OFF, 60_000).split("\0");
    return [...new Set(keys.filter(Boolean).map((k) => k.replace(/^filter\.(.*)\.[a-z]+$/s, "$1")))];
  } catch (e) {
    if (e?.status === 1) return [];
    throw e;
  }
}

/**
 * git を流す関数を返す。at は場所を決める引数（["-C", path] か ["--git-dir", dir]）で、空なら repo の外。
 * filters は、打ち消した filter の数。0でなければ、作業ツリーに書き出すと中身が変わる
 */
export function repoGit(at = []) {
  const filters = filtersOf(at);
  const config = [...OFF, ...filters.flatMap((f) => [...["clean", "smudge", "process"].map((x) => [`filter.${f}.${x}`, ""]), [`filter.${f}.required`, "false"]])];
  const git = (args, timeout = 60_000) => exec([...at, ...args], config, timeout);
  git.filters = filters.length;
  return git;
}

/** 追跡していないものを含めて、変更があるか。git は submodule の中の git に上の設定を渡さないので、中は1つずつ自分で見る */
export function hasChanges(path, git = repoGit(["-C", path])) {
  if (git(["status", "--porcelain", "--ignore-submodules=dirty"])) return true;
  if (!existsSync(`${path}/.gitmodules`)) return false;
  const subs = git(["ls-files", "--stage", "-z"]).split("\0").filter((l) => l.startsWith("160000 ")).map((l) => `${path}/${l.slice(l.indexOf("\t") + 1)}`);
  return subs.some((s) => existsSync(`${s}/.git`) && hasChanges(s));
}
