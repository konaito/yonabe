// setup、teardown、check-access が使う共通の部品。Cloudflare の操作は cf（Cloudflare 公式の CLI）に任せる。
// 何を作ったかは ~/.config/action/<名前>/state.json に ID で残す。消すのは、そこに載っているものだけ
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lookup, Resolver } from "node:dns/promises";
import { request } from "node:https";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { LEGACY_CONFIG, LEGACY_STATE_DIR, newOrLegacy } from "../lib/legacy-names";
import { hostOf, parseSettings, type Settings } from "../lib/settings";

export const ROOT = join(import.meta.dir, "..");
export const CONFIG_NAME = "action.config.json";
export const CONFIG = newOrLegacy(join(ROOT, CONFIG_NAME), join(ROOT, LEGACY_CONFIG), existsSync);
export const LOCK = join(ROOT, "void.lock.json");
const BIN = join(ROOT, "node_modules", ".bin");
export const SECRET = "AGENT_CLOUD_SECRET";
/** Void がコンテナのイメージを置く repository。同じアカウントのほかの Void アプリと共用なので、タグでしか見分けられない */
export const IMAGE_REPO = "void-sandbox-build";

export class Stop extends Error {}
export const say = (s = "") => console.log(s);
export const step = (s: string) => console.log(`\n> ${s}`);

// ---- 引数と質問

export function flags(argv: string[], known: { value?: string[]; bool?: string[] }) {
  const value: Record<string, string> = {};
  const bool = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const [k = "", inline] = argv[i]!.split(/=(.*)/s);
    if (known.bool?.includes(k) && inline === undefined) bool.add(k);
    else if (known.value?.includes(k)) {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith("--")) throw new Stop(`${k} needs a value`);
      value[k] = v;
    } else throw new Stop(`Unknown option ${k}. Known: ${[...(known.value ?? []), ...(known.bool ?? [])].join(" ")}`);
  }
  return { value, bool };
}

export async function ask(q: string, fallback = ""): Promise<string> {
  if (!process.stdin.isTTY) throw new Stop(`Cannot ask "${q}" without a terminal. Pass it as an option (see README).`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`${q}${fallback ? ` [${fallback}]` : ""}: `)).trim() || fallback;
  } finally {
    rl.close();
  }
}

// ---- 設定と記録

export const readSettings = (): Settings | null => (existsSync(CONFIG) ? parseSettings(JSON.parse(readFileSync(CONFIG, "utf8"))) : null);
export const writeSettings = (s: Settings) => writeAtomic(CONFIG, `${JSON.stringify(parseSettings(s), null, 2)}\n`);

export type AccessApp = { id: string; host: string; aud: string };
export type State = {
  version: 1;
  name: string;
  accountId: string;
  workerId?: string;
  bucket?: string;
  serviceTokenId?: string;
  accessApps?: AccessApp[];
  containerAppId?: string;
  /** 自分のデプロイが置いたイメージのタグ。新しいものが後ろ */
  imageTags?: string[];
};

export function stateDir(name: string) {
  const home = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return newOrLegacy(join(home, "action", name), join(home, LEGACY_STATE_DIR, name), existsSync);
}
export const configCopy = (dir: string) => newOrLegacy(join(dir, CONFIG_NAME), join(dir, LEGACY_CONFIG), existsSync);
export function writeAtomic(path: string, text: string, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text, { mode });
  renameSync(`${path}.tmp`, path);
}
export class Store {
  readonly dir: string;
  state: State;
  constructor(name: string, accountId: string) {
    this.dir = stateDir(name);
    const f = this.path("state.json");
    this.state = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as State) : { version: 1, name, accountId };
    if (this.state.accountId !== accountId) throw new Stop(`${f} belongs to another Cloudflare account (${this.state.accountId}). Choose another --name, or sign in to that account.`);
  }
  path(file: string) {
    return join(this.dir, file);
  }
  read(file: string): string | null {
    return existsSync(this.path(file)) ? readFileSync(this.path(file), "utf8") : null;
  }
  write(file: string, text: string) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeAtomic(this.path(file), text);
  }
  save(p: Partial<State>) {
    this.state = { ...this.state, ...p };
    this.write("state.json", `${JSON.stringify(this.state, null, 2)}\n`);
  }
  destroy() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

// ---- cf と void

export class CfError extends Error {
  constructor(readonly args: string[], readonly detail: string) {
    super(`cf ${args.slice(0, 4).join(" ")} failed: ${detail}`);
  }
  get notFound() {
    return /\b404 Not Found\b/.test(this.detail);
  }
}

const env = (accountId?: string, extra: Record<string, string> = {}) => ({ ...process.env, ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}), ...extra }) as Record<string, string>;

/** cf は標準出力に JSON を出し、一覧のときは前か後ろに result_info: の行を足す */
export function parseCf(out: string): unknown {
  const text = out.split("\n").filter((l) => !l.startsWith("result_info:")).join("\n").trim();
  return text ? JSON.parse(text) : null;
}

export class Cf {
  constructor(readonly accountId?: string) {}
  async run<T = unknown>(...args: string[]): Promise<T> {
    const p = Bun.spawn([join(BIN, "cf"), ...args], { cwd: ROOT, env: env(this.accountId), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new CfError(args, (err || out).replace(/[┌│└]/g, " ").replace(/\s+/g, " ").trim().slice(0, 600));
    try {
      return parseCf(out) as T;
    } catch {
      throw new CfError(args, `unexpected output: ${out.slice(0, 200)}`);
    }
  }
  /** 無ければ null */
  async get<T = unknown>(...args: string[]): Promise<T | null> {
    try {
      return await this.run<T>(...args);
    } catch (e) {
      if (e instanceof CfError && e.notFound) return null;
      throw e;
    }
  }
  worker = async (name: string) => (await this.run<Worker[]>("workers", "list")).find((w) => w.name === name) ?? null;
  containerApp = async (name: string) => (await this.run<{ id: string; name: string }[]>("containers", "applications", "list")).find((a) => a.name === name) ?? null;
}
export type Worker = {
  id: string;
  name: string;
  subdomain?: { enabled: boolean; previews_enabled: boolean; url?: string | null };
  references?: { domains?: { hostname: string }[] };
};

/** 出力を画面に流しながら取っておく */
export async function voidCli(args: string[], o: { accountId: string; env?: Record<string, string>; stdin?: string; seen?: (out: string) => void }): Promise<{ code: number; out: string }> {
  const p = Bun.spawn([join(BIN, "void"), ...args], { cwd: ROOT, env: env(o.accountId, { CI: "1", ...o.env }), stdin: o.stdin === undefined ? "ignore" : new TextEncoder().encode(o.stdin), stdout: "pipe", stderr: "pipe" });
  let out = "";
  const tee = async (s: ReadableStream<Uint8Array>) => {
    const d = new TextDecoder();
    for await (const c of s) {
      const t = d.decode(c, { stream: true });
      out += t;
      process.stdout.write(t);
      o.seen?.(out);
    }
  };
  await Promise.all([tee(p.stdout), tee(p.stderr)]);
  return { code: await p.exited, out };
}

/** 端末の幅で折り返された出力から、色と改行を外す */
const flat = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");

/** 待ってからやり直せば通る失敗だけを返す。address は新しい住所に手元からまだ届かない、stale は Cloudflare の一覧が古い。ほかの失敗はやり直さない */
export function retryReason(out: string): "address" | "stale" | null {
  const t = flat(out);
  if (/did not pass \/__void\/ready|\/__void\/ready could not be verified/.test(t) && t.includes('"fetch failed"')) return "address";
  if (t.includes("could not verify which Worker Version would supply inherited secrets") || t.includes("the active Worker Version is not the latest upload") || (t.includes("trigger synchronization failed") && t.includes("Live now: unknown")))
    return "stale";
  return null;
}
export const imageTagsIn = (out: string) => [...new Set([...flat(out).matchAll(new RegExp(`${IMAGE_REPO}:([0-9a-f-]{36})`, "g"))].map((m) => m[1]!))];

/** 手元の Docker に残る、送ったイメージの名札も外す */
export function dropLocalImage(accountId: string, tag: string) {
  Bun.spawnSync(["docker", "rmi", `registry.cloudflare.com/${accountId}/${IMAGE_REPO}:${tag}`], { stdout: "ignore", stderr: "ignore" });
}

// ---- 外からの確認

/** 手元の DNS が古い答えを覚えていても確かめられるよう、1.1.1.1 で引く */
const dns = new Resolver();
dns.setServers(["1.1.1.1", "1.0.0.1"]);

/** 手元の DNS で名前が引けて、証明書も通るまで待つ。「無い」という答えは30分ほど覚えられることがある */
export async function waitForAddress(host: string, minutes = 35): Promise<boolean> {
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await Bun.sleep(10_000)) {
    if ((await lookup(host).catch(() => null)) && (await probe(`https://${host}/__void/ready`)).status) return true;
  }
  return false;
}

/** 応答の番号。名前が引けないか、つながらなければ 0 */
export async function probe(url: string, o: { method?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; location: string }> {
  const u = new URL(url);
  const ip = (await dns.resolve4(u.hostname).catch(() => []))[0];
  if (!ip) return { status: 0, location: "" };
  return new Promise((done) => {
    const r = request({ host: ip, servername: u.hostname, path: u.pathname + u.search, method: o.method ?? "GET", headers: { host: u.hostname, "user-agent": "action-check", ...o.headers }, timeout: 15_000 }, (res) => {
      res.resume();
      done({ status: res.statusCode ?? 0, location: res.headers.location ?? "" });
    });
    r.on("upgrade", (res, socket) => (socket.destroy(), done({ status: res.statusCode ?? 101, location: "" })));
    r.on("timeout", () => r.destroy());
    r.on("error", () => done({ status: 0, location: "" }));
    r.end();
  });
}

/** 未ログインの要求が中身に届かないことと、使わない入口が閉じていることを見る */
export async function checkAccess(s: Settings, o: { version?: string } = {}): Promise<boolean> {
  const host = hostOf(s);
  if (!host) throw new Stop("No address in action.config.json yet. Run `bun run setup` first.");
  const origin = `https://${host}`;
  let good = true;
  const row = (name: string, ok: boolean, got: string) => {
    good &&= ok;
    say(`  ${ok ? "ok" : "NG"}  ${name}  ${got}`);
  };
  const refused = async (name: string, url: string, init?: Parameters<typeof probe>[1]) => {
    const r = await probe(url, init);
    // ログインへの 302 は、自分のチームの Access に向いているものだけを数える
    const login = r.status === 302 && (!s.access || r.location.startsWith(`${s.access.teamDomain}/`));
    row(name, login || r.status === 401 || r.status === 403, `${r.status}${login ? " (Access login)" : ""}`);
  };
  const closed = async (name: string, url: string) => {
    const r = await probe(url);
    row(name, r.status === 404 || r.status === 0, r.status ? String(r.status) : "no such host");
  };
  say(`Signed-out requests to ${origin}`);
  // /_t3/index.html は Assets に実際にある。Access より先に Assets が答える設定（run_worker_first）に変わると、ここが 200 になる
  for (const p of ["/", "/action", "/action/api/status", "/ws", "/api/auth/session", "/guest?share=x", "/api/guest/stream?share=x", "/assets/x.js", "/_t3/index.html", "/__void/ready"]) await refused(`GET ${p}`, origin + p);
  await refused("POST /action/api/start", `${origin}/action/api/start`, { method: "POST", headers: { origin } });
  await refused("POST /api/mcp", `${origin}/api/mcp`, { method: "POST", headers: { "content-type": "application/json" } });
  await refused("WebSocket /ws", `${origin}/ws`, { headers: { origin, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
  await refused("forged JWT", `${origin}/action/api/status`, { headers: { "cf-access-jwt-assertion": "a.b.c", cookie: "CF_Authorization=a.b.c" } });
  if (s.workersSubdomain) {
    const dev = `${s.name}.${s.workersSubdomain}.workers.dev`;
    if (s.domain) await closed("workers.dev is off", `https://${dev}/action/api/status`);
    if (o.version) await closed("version URL is off", `https://${o.version.slice(0, 8)}-${dev}/action/api/status`);
  }
  return good;
}

export async function main(f: () => Promise<void>) {
  try {
    await f();
  } catch (e) {
    console.error(`\nStopped: ${e instanceof Error ? e.message : e}`);
    if (!(e instanceof Stop) && !(e instanceof CfError)) console.error(e);
    process.exit(1);
  }
}

/** Access のアプリの値を入れ直す。/api/runs と /api/mcp のアプリ（access.runsAud、access.mcpAud）は導入した人が書くので残す */
export const withAccess = (s: Settings, teamDomain: string, aud: string): Settings => ({ ...s, access: { ...s.access, teamDomain, aud } });
