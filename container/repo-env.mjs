// repo ごとの環境変数をコンテナの中で扱う台本。Worker の Durable Object が node の利用者の exec で呼ぶ。
//   node repo-env.mjs put <owner/repo>   AGENT_CLOUD_REPO_ENV（JSON の {名前: 値}）で、その repo の分を丸ごと入れ替える。{} なら消す
//   node repo-env.mjs clear              全部の repo の分を消す
//   node repo-env.mjs take               yonabe-env need が置いた「足りない変数」を読んで消す。state.mjs の turns も take() を使う
//
// 置き場（/tmp。退避に入らず、コンテナを止めると消える）
//   env/<owner>/<repo>.sh      1行に export NAME='値'。SessionStart の hook（repo-env-hook.sh）が CLAUDE_ENV_FILE に書いた1行が、Bash のたびに読む
//   env/<owner>/<repo>.names   名前だけを1行に1つ。hook の案内と yonabe-env list が読む
//   env-need/*.json            {"repo","names","thread","at"}。yonabe-env need が書く
// 値は文にも標準エラーにも出さない。JSON.parse の例外の文は入力の一部を写すので、決まった文に替える
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

const RUN = process.env.AGENT_CLOUD_RUN ?? "/tmp/agent-cloud";
const ENV = `${RUN}/env`;
const NEED = `${RUN}/env-need`;
// github.mjs の REPO と同じ形。github.mjs は import すると CLI が動くので写す
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const THREAD = /^[A-Za-z0-9:._-]{0,200}$/;
const MAX_NEEDS = 50;
const MAX_NAMES = 20;
const MAX_NEED_BYTES = 16 * 1024;

class Fail extends Error {}

const dir700 = (path) => {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
};

function parseVars(raw) {
  let vars;
  try {
    vars = JSON.parse(raw ?? "");
  } catch {
    throw new Fail("AGENT_CLOUD_REPO_ENV is not valid JSON");
  }
  if (!vars || typeof vars !== "object" || Array.isArray(vars)) throw new Fail("AGENT_CLOUD_REPO_ENV must be a JSON object");
  for (const [name, value] of Object.entries(vars)) {
    if (!NAME.test(name)) throw new Fail("a variable name is not valid");
    if (typeof value !== "string" || value.includes("\0")) throw new Fail("a variable value must be a string without NUL");
  }
  return vars;
}

const quote = (v) => `'${v.replaceAll("'", `'\\''`)}'`;

function put(repo) {
  if (!REPO.test(repo ?? "")) throw new Fail("the repository is not valid");
  const vars = parseVars(process.env.AGENT_CLOUD_REPO_ENV);
  const [owner, name] = repo.toLowerCase().split("/");
  const base = `${ENV}/${owner}/${name}`;
  const names = Object.keys(vars).sort();
  if (!names.length) {
    rmSync(`${base}.sh`, { force: true });
    rmSync(`${base}.names`, { force: true });
    return { names: 0 };
  }
  mkdirSync(RUN, { recursive: true });
  dir700(ENV);
  dir700(`${ENV}/${owner}`);
  const files = [
    [`${base}.sh`, names.map((n) => `export ${n}=${quote(vars[n])}\n`).join("")],
    [`${base}.names`, names.map((n) => `${n}\n`).join("")],
  ];
  // 一時ファイルの名前は .tmp で終わる。置き場の名前は .sh か .names で終わるので、別の repo の分とぶつからない
  for (const [file, body] of files) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, file);
  }
  return { names: names.length };
}

function clear() {
  rmSync(ENV, { recursive: true, force: true });
  return { cleared: true };
}

function needOf(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { repo, names, thread = "", at } = body;
  if (typeof repo !== "string" || !REPO.test(repo)) return null;
  if (!Array.isArray(names) || names.length < 1 || names.length > MAX_NAMES) return null;
  if (!names.every((n) => typeof n === "string" && NAME.test(n))) return null;
  if (typeof thread !== "string" || !THREAD.test(thread)) return null;
  if (!Number.isSafeInteger(at) || at <= 0) return null;
  return { repo: repo.toLowerCase(), names: [...new Set(names)], thread, at };
}

/** dir の *.json を最大 max 件読んで消す。別名に移してから読むので、同時に呼ばれても同じものを2回返さない。projects.mjs も使う */
export function takeFiles(dir, parse, max = MAX_NEEDS, bytes = MAX_NEED_BYTES) {
  let files;
  try {
    files = readdirSync(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const out = [];
  for (const f of files.filter((x) => x.endsWith(".json")).sort()) {
    if (out.length >= max) break;
    const taken = `${dir}/${f}.${process.pid}.taking`;
    try {
      renameSync(`${dir}/${f}`, taken);
    } catch {
      continue;
    }
    let body = null;
    try {
      if (statSync(taken).size <= bytes) body = JSON.parse(readFileSync(taken, "utf8"));
    } catch {
    } finally {
      rmSync(taken, { force: true });
    }
    const item = parse(body);
    if (item) out.push(item);
  }
  return out;
}

/** env-need/*.json を読んで消す */
export const take = () => takeFiles(NEED, needOf);

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2);
  try {
    let r;
    if (cmd === "put") r = put(arg);
    else if (cmd === "clear") r = clear();
    else if (cmd === "take") r = take();
    else throw new Fail("unknown command");
    process.stdout.write(JSON.stringify(r) + "\n");
  } catch (e) {
    const why = e instanceof Fail ? e.message : `${cmd} failed${typeof e?.code === "string" && /^[A-Z0-9_]+$/.test(e.code) ? ` (${e.code})` : ""}`;
    process.stderr.write(`repo-env: ${why}\n`);
    process.exit(1);
  }
}
