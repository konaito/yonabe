// t3 の画面のファイルを、イメージと同じ t3 の release から取り、Worker の Assets（public/_t3/）に置く（GHSA-78gf）。
// 何を置くかは container/t3-client.json（lock）が決める。イメージも同じ lock と照らす（container/t3-client-check.mjs）。
//   bun scripts/t3-client.ts            lock のとおりに public/_t3/ を置く。vite.config.ts のプラグインも同じ処理を呼ぶ
//   bun scripts/t3-client.ts update     container/Dockerfile の T3_VERSION の release から lock を作り直す。t3 の版を上げるときに流す
//   bun scripts/t3-client.ts check-build  ビルドした Worker が、全部の道で Assets より先に動き、画面のファイルを持つかを確かめる（bun run build が呼ぶ）
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { T3_CLIENT_DIR, type T3ClientLock } from "../lib/t3-client.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCK = join(ROOT, "container/t3-client.json");
const OUT = join(ROOT, "public", T3_CLIENT_DIR.slice(1));
const RELEASES = "https://github.com/pingdotgg/t3code/releases/download";
/** Workers の静的なファイルの上限（https://developers.cloudflare.com/workers/platform/limits/#static-assets）。ファイル数は Free の値 */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 20_000;
/** t3 のサーバが長くキャッシュさせる名前（t3 0.1.16 の handleStaticAndDevRequest と同じ規則） */
const HASHED = /^assets\/.+-[\w-]{8}\.[^/]+$/;

/** subresource integrity と同じ形（sha256-<base64>）。16進は repo の「32 桁か 64 桁の ID」の検査に当たる */
export const integrity = (data: Uint8Array) => `sha256-${createHash("sha256").update(data).digest("base64")}`;
const fromHex = (hex: string) => `sha256-${Buffer.from(hex, "hex").toString("base64")}`;
const cacheDir = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "action", "t3");
const readLock = (): T3ClientLock => JSON.parse(readFileSync(LOCK, "utf8"));
const served = (path: string) => !path.startsWith(".vite/");

export function dockerfileVersion(): string {
  const m = /^ARG T3_VERSION=(\S+)$/m.exec(readFileSync(join(ROOT, "container/Dockerfile"), "utf8"));
  if (!m) throw new Error("container/Dockerfile has no ARG T3_VERSION");
  return m[1];
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => relative(dir, join(d.parentPath, d.name)).split("\\").join("/"))
    .sort();
}

export async function download(url: string, file: string, expected: string | null): Promise<string> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`GET ${url} returned HTTP ${res.status}`);
  const hash = createHash("sha256");
  const tmp = `${file}.part-${process.pid}`;
  const sink = createWriteStream(tmp);
  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      if (!sink.write(chunk)) await new Promise((resolve) => sink.once("drain", resolve));
    }
    sink.end();
    await finished(sink);
  } catch (e) {
    sink.destroy();
    rmSync(tmp, { force: true });
    throw e;
  }
  const got = `sha256-${hash.digest("base64")}`;
  if (expected && got !== expected) {
    rmSync(tmp, { force: true });
    throw new Error(`${url}: sha256 ${got} is not ${expected}`);
  }
  renameSync(tmp, file);
  return got;
}

/** archive を落とし（キャッシュがあれば使い）、sha256 を確かめて、新しい空の dir に広げた client/ の場所を返す */
async function extractClient(lock: Pick<T3ClientLock, "version" | "archive" | "sha256">): Promise<{ dir: string; done: () => void }> {
  mkdirSync(cacheDir(), { recursive: true });
  const archive = join(cacheDir(), lock.archive);
  if (!existsSync(archive) || integrity(readFileSync(archive)) !== lock.sha256) {
    console.error(`t3-client: downloading ${lock.archive}`);
    await download(`${RELEASES}/v${lock.version}/${lock.archive}`, archive, lock.sha256);
  }
  const work = mkdtempSync(join(tmpdir(), "action-t3-client-"));
  untar(archive, work);
  const dir = join(work, "client");
  if (!existsSync(join(dir, "index.html"))) throw new Error(`${lock.archive} has no client/index.html`);
  return { dir, done: () => rmSync(work, { recursive: true, force: true }) };
}

export function untar(archive: string, into: string): void {
  const tar = spawnSync("tar", ["-xzf", archive, "-C", into, "--strip-components=1"], { stdio: ["ignore", "ignore", "pipe"] });
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.error?.message ?? tar.stderr.toString()}`);
}

/** dir の中身が lock の配るファイルと同じか。違いを文で返す。同じなら空 */
export function differences(dir: string, lock: T3ClientLock): string[] {
  const want = new Map(lock.files.filter(([p]) => served(p)).map(([p, h]) => [p, h]));
  if (!existsSync(dir)) return [`${dir} is missing`];
  const have = listFiles(dir);
  const out: string[] = [];
  for (const p of have) {
    const h = want.get(p);
    if (!h) out.push(`unexpected ${p}`);
    else if (integrity(readFileSync(join(dir, p))) !== h) out.push(`changed ${p}`);
  }
  for (const p of want.keys()) if (!have.includes(p)) out.push(`missing ${p}`);
  return out;
}

export function checkLimits(lock: T3ClientLock, dir: string) {
  const files = lock.files.filter(([p]) => served(p));
  if (files.length > MAX_FILES) throw new Error(`t3-client: ${files.length} files is over the ${MAX_FILES} static asset limit`);
  for (const [p] of files) {
    const size = statSync(join(dir, p)).size;
    if (size > MAX_FILE_BYTES) throw new Error(`t3-client: ${p} is ${size} bytes, over the 25 MiB static asset limit`);
  }
}

/** public/_t3/ を lock のとおりにする。合っていれば何もしない。archive が lock と違えば止まる */
export async function ensureT3Client(): Promise<{ files: number; changed: boolean }> {
  const lock = readLock();
  if (lock.version !== dockerfileVersion()) throw new Error(`t3-client: container/t3-client.json is for t3 ${lock.version}, but container/Dockerfile installs ${dockerfileVersion()}. Run bun scripts/t3-client.ts update`);
  const count = lock.files.filter(([p]) => served(p)).length;
  if (differences(OUT, lock).length === 0) {
    checkLimits(lock, OUT);
    return { files: count, changed: false };
  }
  const { dir, done } = await extractClient(lock);
  try {
    rmSync(join(dir, ".vite"), { recursive: true, force: true });
    const diff = differences(dir, lock);
    if (diff.length) throw new Error(`t3-client: ${lock.archive} does not match container/t3-client.json: ${diff.slice(0, 5).join(", ")}`);
    checkLimits(lock, dir);
    mkdirSync(dirname(OUT), { recursive: true });
    const next = `${OUT}.next-${process.pid}`;
    rmSync(next, { recursive: true, force: true });
    renameSync(dir, next);
    rmSync(OUT, { recursive: true, force: true });
    renameSync(next, OUT);
  } finally {
    done();
  }
  return { files: count, changed: true };
}

async function update() {
  const version = dockerfileVersion();
  const archive = `t3-${version}-linux-x64.tar.gz`;
  const sums = await (await fetch(`${RELEASES}/v${version}/SHA256SUMS`)).text();
  const line = sums.split(/\r?\n/).map((l) => /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(l.trim())).find((m) => m?.[2] === archive);
  if (!line) throw new Error(`${archive} is not listed in the release's SHA256SUMS`);
  const { dir, done } = await extractClient({ version, archive, sha256: fromHex(line[1]) });
  try {
    const manifest = JSON.parse(readFileSync(join(dir, ".vite/manifest.json"), "utf8")) as Record<string, { file: string; css?: string[]; assets?: string[] }>;
    const built = new Set(Object.values(manifest).flatMap((e) => [e.file, ...(e.css ?? []), ...(e.assets ?? [])]));
    const files = listFiles(dir).map((p): [string, string, 0 | 1] => [p, integrity(readFileSync(join(dir, p))), HASHED.test(p) && built.has(p) ? 1 : 0]);
    const lock: T3ClientLock = { version, archive, sha256: fromHex(line[1]), files };
    checkLimits(lock, dir);
    const body = `{\n  "version": ${JSON.stringify(version)},\n  "archive": ${JSON.stringify(archive)},\n  "sha256": ${JSON.stringify(lock.sha256)},\n  "files": [\n${files.map((f) => `    ${JSON.stringify(f)}`).join(",\n")}\n  ]\n}\n`;
    writeFileSync(LOCK, body);
    console.log(`t3-client: wrote container/t3-client.json for t3 ${version} (${files.length} files)`);
  } finally {
    done();
  }
}

if (import.meta.main) {
  const cmd = process.argv[2];
  if (cmd === "update") await update();
  else if (cmd === "check-build") {
    const problem = assetsProblem(join(ROOT, "dist")) ?? outputProblem(join(ROOT, ".cloudflare/output"));
    if (problem) throw new Error(`t3-client: ${problem}`);
    console.log("t3-client: the built Worker runs before Assets on every path and has the t3 client");
  }  else if (!cmd) {
    const r = await ensureT3Client();
    console.log(`t3-client: public${T3_CLIENT_DIR} has ${r.files} files${r.changed ? " (replaced)" : ""}`);
  } else throw new Error(`unknown command: ${cmd}`);
}

/**
 * Void が書いた Worker の設定で、全部の道が Assets より先に Worker（Access の middleware）を通り、t3 の画面が Assets に入ったか。
 * 外れると、Access の検査の前に Assets が配られるか、画面の無い Worker が出る
 */
export function assetsProblem(dist: string): string | null {
  const file = join(dist, "ssr/wrangler.json");
  if (!existsSync(file)) return `${file} is missing`;
  const assets = (JSON.parse(readFileSync(file, "utf8")) as { assets?: { binding?: string; directory?: string; run_worker_first?: unknown } }).assets;
  if (assets?.binding !== "ASSETS") return "the ASSETS binding is missing";
  if (!Array.isArray(assets.run_worker_first) || !assets.run_worker_first.includes("/**")) return `assets.run_worker_first is ${JSON.stringify(assets.run_worker_first)}, not ["/**"]`;
  const dir = join(dist, "ssr", assets.directory ?? "");
  if (!existsSync(join(dir, T3_CLIENT_DIR.slice(1), "index.html"))) return `${dir}${T3_CLIENT_DIR}/index.html is missing`;
  return null;
}

/** void deploy が読む Build Output（.cloudflare/output/v1、node_modules/void/docs/guide/deployment.md）にも同じことを見る。無ければ dist だけを見る */
export function outputProblem(output: string): string | null {
  const workers = join(output, "v1/workers");
  if (!existsSync(workers)) return null;
  const names = readdirSync(workers);
  if (names.length === 0) return `${workers} has no Worker`;
  for (const name of names) {
    const file = join(workers, name, "worker.config.json");
    if (!existsSync(file)) return `${file} is missing`;
    const c = JSON.parse(readFileSync(file, "utf8")) as { assets?: { runWorkerFirst?: unknown }; env?: Record<string, { type?: string }> };
    if (c.env?.ASSETS?.type !== "assets") return `${file}: the ASSETS binding is missing`;
    if (!Array.isArray(c.assets?.runWorkerFirst) || !c.assets.runWorkerFirst.includes("/**")) return `${file}: assets.runWorkerFirst is ${JSON.stringify(c.assets?.runWorkerFirst)}, not ["/**"]`;
    if (!existsSync(join(workers, name, "assets", T3_CLIENT_DIR.slice(1), "index.html"))) return `${join(workers, name, "assets")}${T3_CLIENT_DIR}/index.html is missing`;
  }
  return null;
}

/** vite.config.ts のプラグイン。開発サーバーとビルド（void deploy のビルドを含む）の始めに public/_t3/ を置く */
export function t3ClientPlugin(): import("vite").Plugin {
  let ready: Promise<unknown> | null = null;
  return {
    name: "action-t3-client",
    async config() {
      ready ??= ensureT3Client();
      await ready;
    },
  };
}
