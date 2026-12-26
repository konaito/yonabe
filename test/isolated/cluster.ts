// 台帳（main）と run の台を、別々の Durable Object として動かす土台（#50）。保存先、alarm、コンテナ、T3 Code は1台ごとに分ける。
// Durable Object の呼び出しは、引数と結果を写して渡し、例外は文だけを伝える。mock.module は同じプロセスの試験の全部に効くので、別のプロセスで流す
import { mock, setSystemTime } from "bun:test";
import { seal } from "../../lib/crypto";
import type { Run } from "../../lib/runs";
import oneContainer from "../fixtures/one-container.json";

const SECRET = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
export const MIN = 60_000;

// ---- 時計

let now = 0;
const setNow = (t: number) => setSystemTime((now = t));
export const clock = () => now;

// ---- Durable Object

type Store = Map<string, unknown>;
type Node = { name: string; store: Store; alarm: number | null; instance: Record<string, (...a: unknown[]) => Promise<unknown>>; busy: boolean };
const nodes = new Map<string, Node>();
export const pendingWork: Promise<unknown>[] = [];
/** 名前の Durable Object に届かない呼び出し。`main.unitClosed` のように書く。台帳の run の操作は `main.unitRun:started` のように1つだけ切れる */
export const cut = new Set<string>();
export const rpc: string[] = [];
let startsToCut = 0;
/** 台を起こす次の呼び出しを、何回か届かなくする */
export const cutStarts = (n: number) => void (startsToCut = n);
let env: Record<string, unknown>;

function storageOf(n: Node) {
  const read = (k: string) => structuredClone(n.store.get(k));
  return {
    get: async (k: string | string[]) => (Array.isArray(k) ? new Map(k.filter((x) => n.store.has(x)).map((x) => [x, read(x)])) : read(k)),
    put: async (k: string | Record<string, unknown>, v?: unknown) => {
      for (const [key, value] of typeof k === "string" ? [[k, v] as const] : Object.entries(k)) n.store.set(key, structuredClone(value));
    },
    delete: async (k: string) => n.store.delete(k),
    list: async ({ prefix }: { prefix: string }) => new Map([...n.store.keys()].filter((k) => k.startsWith(prefix)).map((k) => [k, read(k)])),
    getAlarm: async () => n.alarm,
    setAlarm: async (t: number) => void (n.alarm = t),
    deleteAlarm: async () => void (n.alarm = null),
  };
}
let Workspace: new (ctx: unknown, env: unknown) => Node["instance"];
function nodeOf(name: string): Node {
  let n = nodes.get(name);
  if (!n) {
    n = { name, store: new Map(), alarm: null, instance: {}, busy: false };
    nodes.set(name, n);
    n.instance = new Workspace({ storage: storageOf(n), id: { name }, waitUntil: (p: Promise<unknown>) => void pendingWork.push(p) }, env);
  }
  return n;
}
const stub = (name: string) =>
  new Proxy({} as Record<string, (...a: unknown[]) => Promise<unknown>>, {
    get: (_t, op: string) =>
      op === "then"
        ? undefined
        : async (...args: unknown[]) => {
            rpc.push(`${name}.${op}${op === "unitRun" ? `:${args[2]}` : ""}`);
            if (cut.has(`${name}.${op}`) || cut.has(`${name}.${op}:${args[2]}`) || (op === "unitStart" && startsToCut > 0 && startsToCut--)) throw new Error(`${name} is unreachable`);
            const sent = structuredClone(args);
            try {
              return structuredClone(await nodeOf(name).instance[op](...sent));
            } catch (e) {
              throw new Error(e instanceof Error ? e.message : String(e));
            }
          },
  });

// ---- コンテナと T3 Code

export type Said = { type: string; text: string; position: number };
export type Thread = {
  threadId: string; title: string; branch: string; status: string; runCount: number; reply: string; failure: string; sent: string[]; killed: number; updatedAt: number;
  project?: string; worktree?: string; messages?: Said[];
};
export type Providers = { codex: boolean; antigravity: boolean };
type Home = { environment: string; threads: Record<string, Thread>; repos: string[]; claude: Record<string, string>; providers?: Providers; t3Defaults?: string[] };
export type Box = {
  id: string; up: boolean; home: Home; boots: number; runFiles: Record<string, string>; log: string[]; tmp: Map<string, string>; fail: Set<string>; during: Map<string, () => Promise<void>>; envNeed: unknown[];
  /** No project の会話の Claude が yonabe-project start で置いた頼み */
  starts: unknown[];
  /** container/task.mjs が run ごとに置く状態。コンテナが落ちると無くなる */
  tasks: Record<string, Task>;
  /** 命令に最後に渡した環境変数。managed settings の MCP の drop-in は "mcp" */
  given: Map<string, Record<string, string>>;
};
/** 偽の container/task.mjs が覚える1件。launch は start に渡った YONABE_TASK */
export type Task = {
  launch: { repo: string; commit: string; cwd: string; argv: string[]; timeoutSec: number; env: Record<string, string>; redact: string[] };
  starts: number; state: "running" | "done"; exitCode: number | null; timedOut: boolean; lost: boolean; spawnError: string | null; tail: string; bytes: number; stopped: boolean; startedAt: number; endedAt: number | null;
};
/** 命令が終わった形にする */
export function endTask(t: Task, how: Partial<Pick<Task, "exitCode" | "timedOut" | "lost" | "spawnError" | "tail">> = {}) {
  Object.assign(t, { state: "done", exitCode: 0, endedAt: now, ...how });
  t.bytes = new TextEncoder().encode(t.tail).length;
}
export const boxes = new Map<string, Box>();
let ids = 0;
/** t3 の environmentId は UUID の形。lib/routing.ts は形の違う値を environmentId と見なさない */
const freshHome = (): Home => ({ environment: `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`, threads: {}, repos: [], claude: {} });
export function boxOf(id: string): Box {
  let b = boxes.get(id);
  if (!b) boxes.set(id, (b = { id, up: false, home: freshHome(), boots: 0, runFiles: {}, log: [], tmp: new Map(), fail: new Set(), during: new Map(), envNeed: [], starts: [], tasks: {}, given: new Map() }));
  return b;
}
/** コンテナが落ちる。保存していないホームは無くなる */
export const crash = (id: string) => void (boxOf(id).up = false);
/** 次のターンが終わった形にする。PR を出したことにするときは pr を渡す */
export function endTurn(t: Thread, how: { status?: string; reply?: string; failure?: string } = {}) {
  Object.assign(t, { status: "completed", reply: "", failure: "", updatedAt: now }, how);
}

const bytes = (s: string) => new TextEncoder().encode(s).buffer;
async function exec(b: Box, argv: string[], envs: Record<string, string> = {}): Promise<string> {
  const line = argv.join(" ");
  const said = /node \/opt\/agent-cloud\/(\S+) (\S+)/.exec(line);
  const name = said ? `${said[1]} ${said[2]}` : /t3 thread (start|send)|start-t3|stop-t3|session issue|pgrep|mkdir|update-ca/.exec(line)?.[0] ?? "";
  if (!b.up) {
    Object.assign(b, { up: true, home: freshHome(), boots: b.boots + 1, runFiles: {}, tmp: new Map(), tasks: {} });
    b.log.push("boot");
  }
  b.log.push(name);
  b.given.set(line.includes("50-yonabe-mcp.json") ? "mcp" : name, envs);
  const failure = [...b.fail].find((f) => f === name || f.startsWith(`${name}: `));
  if (failure) throw new Error(failure === name ? `${name} failed` : failure);
  await b.during.get(name)?.();
  if (name === "github.mjs open") {
    const repo = argv.at(-1)!;
    const cloned = !b.home.repos.includes(repo);
    if (cloned) b.home.repos.push(repo);
    return JSON.stringify({ path: `/home/node/work/${repo}`, cloned, added: cloned });
  }
  if (name === "t3 thread start") {
    const [, , branch, title, file] = argv.slice(argv.indexOf("sh", argv.indexOf("-c")) + 1);
    const threadId = `mcp:${++ids}`;
    const messages = [{ type: "user_message", text: b.tmp.get(file) ?? "", position: 0 }];
    b.home.threads[threadId] = { threadId, title, branch, status: "running", runCount: 1, reply: "", failure: "", sent: [], killed: 0, updatedAt: now, messages };
    return JSON.stringify({ threadId, projectId: "p", runId: "run:1" });
  }
  if (name === "t3 thread send") {
    const t = b.home.threads[argv.at(-2)!];
    if (!t) throw new Error("t3 thread send (exit 1): thread not found");
    t.sent.push(b.tmp.get(argv.at(-1)!) ?? "");
    Object.assign(t, { status: "running", runCount: t.runCount + 1, updatedAt: now });
    return "{}";
  }
  if (name === "pgrep") {
    const t = b.home.threads[argv.at(-1)!];
    if (t) Object.assign(t, { status: "failed", failure: "Claude Code process exited with code 143", killed: t.killed + 1, updatedAt: now });
    return "1";
  }
  if (name === "state.mjs turns") {
    const envNeed = line.includes("--env") ? b.envNeed.splice(0) : undefined;
    const projectStarts = line.includes("--env") ? b.starts.splice(0) : undefined;
    return JSON.stringify({ active: Object.values(b.home.threads).filter((t) => t.status === "running").length, waiting: 0, completed: 0, failed: 0, envNeed, projectStarts });
  }
  if (name === "state.mjs save") {
    const body = JSON.stringify(line.includes("--no-claude-config") ? { ...b.home, claude: {} } : b.home);
    b.tmp.set("/tmp/agent-cloud/save.bin", body);
    return JSON.stringify({ path: "/tmp/agent-cloud/save.bin", size: body.length, ms: 1, live: line.includes("--live") });
  }
  if (name === "state.mjs restore") {
    b.home = { claude: {}, ...JSON.parse(b.tmp.get("/tmp/agent-cloud/restore.bin")!) };
    return JSON.stringify({ ms: 1, size: 1 });
  }
  if (name === "state.mjs claude-save") {
    const fingerprint = JSON.stringify(b.home.claude);
    if (argv.at(-1) === fingerprint) return JSON.stringify({ changed: false, fingerprint });
    b.tmp.set("/tmp/agent-cloud/claude-config.bin", fingerprint);
    return JSON.stringify({ changed: true, fingerprint, path: "/tmp/agent-cloud/claude-config.bin", size: fingerprint.length, ms: 1, settings: "copied" });
  }
  if (name === "state.mjs claude-apply") {
    b.home.claude = JSON.parse(b.tmp.get("/tmp/agent-cloud/claude-config-in.bin")!);
    return JSON.stringify({ ms: 1, size: 1 });
  }
  if (name === "state.mjs runfiles") {
    Object.assign(b.runFiles, JSON.parse(b.tmp.get("/tmp/agent-cloud/runfiles.json")!));
    return JSON.stringify({ written: 1 });
  }
  if (name === "repo-env.mjs take") return JSON.stringify(b.envNeed.splice(0));
  if (said?.[1] === "task.mjs") {
    const id = argv.at(-1)!;
    const t = b.tasks[id];
    const seen = (x: Task | undefined) =>
      JSON.stringify(
        x
          ? { state: x.state, exitCode: x.exitCode, signal: null, timedOut: x.timedOut, stopped: x.stopped, lost: x.lost, spawnError: x.spawnError, bytes: x.bytes, tail: x.tail, startedAt: x.startedAt, endedAt: x.endedAt }
          : { state: "missing", exitCode: null, signal: null, timedOut: false, stopped: false, lost: false, spawnError: null, bytes: 0, tail: "", startedAt: null, endedAt: null },
      );
    if (name === "task.mjs start") {
      if (t) return JSON.stringify({ started: false });
      b.tasks[id] = { launch: JSON.parse(envs.YONABE_TASK!), starts: 1, state: "running", exitCode: null, timedOut: false, lost: false, spawnError: null, tail: "", bytes: 0, stopped: false, startedAt: now, endedAt: null };
      return JSON.stringify({ started: true });
    }
    if (name === "task.mjs read") return seen(t);
    if (name === "task.mjs clean") {
      delete b.tasks[id];
      return JSON.stringify({ removed: Boolean(t) });
    }
    if (name === "task.mjs stop" && t?.state === "running") Object.assign(t, { state: "done", stopped: true, exitCode: 143, endedAt: now });
    return seen(t);
  }
  if (name === "projects.mjs take") return JSON.stringify(b.starts.splice(0));
  if (line.includes("YONABE_T3_PROVIDERS_SCRIPT")) return JSON.stringify(b.home.providers ?? { codex: false, antigravity: false });
  if (name === "session issue") return `token-${b.id}`;
  if (line.includes("YONABE_T3_DEFAULTS_SCRIPT")) {
    b.home.t3Defaults = argv.slice(argv.indexOf("eval(process.env.YONABE_T3_DEFAULTS_SCRIPT)") + 1);
    return JSON.stringify({ written: false, current: "claude-opus-5-5", disabled: [] });
  }
  return "{}";
}
function tool(b: Box, name: string, args: Record<string, any>) {
  const head = (t: Thread) => ({
    threadId: t.threadId, projectId: t.project ?? "p", title: t.title, branch: t.branch, status: t.status, runCount: t.runCount, latestRunId: "run:1", itemCount: 1, pendingRequestCount: 0,
    worktreePath: t.worktree ?? `/home/node/.t3/worktrees/app/${t.threadId}`, link: `http://localhost:3780/threads/${b.home.environment}/${t.threadId}`, updatedAt: new Date(t.updatedAt).toISOString(), createdAt: new Date(t.updatedAt).toISOString(),
  });
  if (name === "t3_thread_list") return { threads: Object.values(b.home.threads).filter((t) => !args.titleContains || t.title.includes(args.titleContains)).map(head), nextCursor: null };
  if (name === "t3_project_list") return { projects: [{ id: "p", repositoryIdentity: { provider: "github", owner: "octo", name: "app" } }, { id: "scratch", workspaceRoot: "/home/node/.t3/scratch" }] };
  const t = b.home.threads[args.threadId];
  if (name !== "t3_thread_read" || !t) return null;
  // t3 v0.1.16 は maxCharsPerItem を 20000 で切り詰め、続きは itemId と textOffset で読ませる
  const max = Math.min(args.maxCharsPerItem ?? 20_000, 20_000);
  const cut = (m: Said, from = 0) => {
    const end = from + max;
    return { ...m, itemId: `item:${m.position}`, text: m.text.slice(from, end), ...(m.text.length > end ? { textTruncated: true, nextTextOffset: end } : {}) };
  };
  if (args.itemId !== undefined) {
    const m = (t.messages ?? []).find((x) => `item:${x.position}` === args.itemId);
    return { thread: head(t), items: m ? [cut(m, args.textOffset ?? 0)] : [] };
  }
  if (args.view === "messages") {
    const said = (t.messages ?? []).filter((m) => m.position > (args.afterPosition ?? -1)).slice(0, args.limit ?? 100);
    return { thread: head(t), items: said.map((m) => cut(m)) };
  }
  const items = [...(t.failure ? [{ type: "error", text: t.failure, runId: "run:1", position: 0 }] : []), { type: "assistant_message", text: t.reply, runId: "run:1", position: 1 }];
  return { thread: head(t), items: args.view === "activity" ? items : [] };
}
async function port(b: Box, req: Request) {
  if (!b.up) throw new Error("the container is not running");
  const path = new URL(req.url).pathname;
  if (path === "/.well-known/t3/environment") return b.fail.has("environment") ? new Response(null, { status: 503 }) : Response.json({ environmentId: b.home.environment });
  if (path === "/api/auth/session") return Response.json({ authenticated: true });
  if (path !== "/mcp") {
    b.log.push(`relay ${req.method} ${path}${new URL(req.url).search}`);
    const seen = { box: b.id, path, authorization: req.headers.get("authorization"), mark: req.headers.get("x-yonabe-env") };
    if ((req.headers.get("accept") ?? "").includes("text/html")) return new Response(`<!doctype html><html><head><title>t3</title></head><body><div id="root"></div><script>${JSON.stringify(seen)}</script></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", etag: '"t3"' } });
    return Response.json(seen, { headers: { etag: '"t3"' } });
  }
  const m = (await req.json()) as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
  const value = m.method === "tools/call" ? tool(b, m.params.name, m.params.arguments) : {};
  return Response.json({ jsonrpc: "2.0", id: m.id, result: value ? { structuredContent: value } : { isError: true, content: [{ text: "thread not found" }] } });
}
async function getSandbox(id: string) {
  const b = boxOf(id);
  return {
    running: async () => b.up,
    destroy: async () => void (b.log.push("destroy"), (b.up = false)),
    run: async (argv: string[], o: { env?: Record<string, string> }) => {
      try {
        return { exitCode: 0, stdout: bytes(await exec(b, argv, o.env)), stderr: new ArrayBuffer(0) };
      } catch (e) {
        return { exitCode: 1, stdout: new ArrayBuffer(0), stderr: bytes((e as Error).message) };
      }
    },
    fetch: (_port: number, req: Request) => port(b, req),
    files: {
      writeFile: async (path: string, body: string | ReadableStream) => {
        const text = typeof body === "string" ? body : await new Response(body).text();
        const file = /^\/tmp\/agent-cloud\/runs\/(.+)$/.exec(path)?.[1];
        if (file) b.runFiles[file] = text;
        else b.tmp.set(path, text);
      },
      readFile: async (path: string) => new Response(b.tmp.get(path)),
    },
  };
}

// ---- R2、GitHub

export const bucket = new Map<string, string>();
export const github = {
  pulls: [] as { number: number; branch: string }[], comments: [] as { issue: number; body: string }[], closed: new Set<number>(),
  /** 既定のブランチの先頭と、その commit の .action/tasks.json。null は無いファイル */
  head: "a".repeat(40), tasksFile: null as string | null, reads: [] as string[],
  /** そのほかの道に置いたファイル。道から中身を引く */
  files: {} as Record<string, string>,
};
const pull = (p: { number: number; branch: string }) => ({
  number: p.number, html_url: `https://github.com/octo/app/pull/${p.number}`, title: `PR ${p.number}`, body: "", state: "open", merged_at: null, head: { ref: p.branch, sha: "abc", repo: { full_name: "octo/app" } }, base: { ref: "main" },
});
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const at = (re: RegExp) => re.exec(url.pathname)?.[1];
  const commented = req.method === "POST" && at(/^\/repos\/octo\/app\/issues\/(\d+)\/comments$/);
  if (commented) {
    github.comments.push({ issue: Number(commented), body: ((await req.json()) as { body: string }).body });
    return Response.json({ id: 1 }, { status: 201 });
  }
  if (url.pathname === "/repos/octo/app") return Response.json({ full_name: "octo/app", private: true, default_branch: "main", archived: false });
  if (url.pathname === "/repos/octo/app/branches/main") return Response.json({ name: "main", commit: { sha: github.head } });
  if (url.pathname === "/repos/octo/app/contents/.action/tasks.json") {
    github.reads.push(url.searchParams.get("ref") ?? "");
    if (github.tasksFile === null || url.searchParams.get("ref") !== github.head) return Response.json({ message: "Not Found" }, { status: 404 });
    const content = btoa(String.fromCharCode(...new TextEncoder().encode(github.tasksFile)));
    return Response.json({ type: "file", encoding: "base64", content: content.replace(/(.{60})/g, "$1\n") });
  }
  const placed = github.files[at(/^\/repos\/octo\/app\/contents\/(.+)$/) ?? ""];
  if (placed !== undefined) return Response.json({ type: "file", encoding: "base64", content: btoa(placed) });
  const issue = at(/^\/repos\/octo\/app\/issues\/(\d+)$/);
  if (issue) return Response.json({ number: Number(issue), title: `issue ${issue}`, body: "b", state: github.closed.has(Number(issue)) ? "closed" : "open", comments: 0, author_association: "OWNER", user: { login: "octo" } });
  const one = github.pulls.find((p) => p.number === Number(at(/^\/repos\/octo\/app\/pulls\/(\d+)$/)));
  if (one) return Response.json(pull(one));
  if (url.pathname === "/repos/octo/app/pulls") return Response.json(github.pulls.filter((p) => url.searchParams.get("head") === `octo:${p.branch}`).map(pull));
  return Response.json({ message: "Not Found" }, { status: 404 });
}) as typeof fetch;
export const logs: string[] = [];
for (const level of ["log", "warn", "error"] as const) console[level] = (...a: unknown[]) => void logs.push(a.map(String).join(" "));

(globalThis as { FixedLengthStream?: unknown }).FixedLengthStream ??= class extends TransformStream {
  constructor(_n: number) {
    super();
  }
};
mock.module("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
mock.module("void/durable", () => ({ defineDurableObject: (d: { class: typeof Workspace }) => ((Workspace = d.class), { get: stub }) }));
mock.module("void/storage", () => ({
  createStorage: () => ({
    put: async (k: string, b: ReadableStream) => {
      const t = await new Response(b).text();
      bucket.set(k, t);
      return { size: t.length };
    },
    get: async (k: string) => (bucket.has(k) ? { body: new Blob([bucket.get(k)!]).stream() } : null),
    delete: async (k: string) => void bucket.delete(k),
  }),
}));
mock.module("void/sandbox", () => ({ VoidPlatformSandbox: class {}, getSandbox }));
await import("../../durable-objects/workspace");

// ---- 試験から使う口

/** 全部を空にして始める。vars は Worker の変数 */
export async function reset(vars: Record<string, string> = {}) {
  env = { AGENT_CLOUD_SECRET: SECRET, STORAGE: {}, ...vars };
  for (const m of [nodes, boxes, bucket]) m.clear();
  for (const s of [cut, github.closed]) s.clear();
  startsToCut = 0;
  for (const a of [rpc, logs, github.pulls, github.comments, github.reads, pendingWork]) a.length = 0;
  Object.assign(github, { head: "a".repeat(40), tasksFile: null, files: {} });
  setNow(Date.UTC(2026, 11, 16, 3));
  put("githubTokens", [{ owner: null, kind: "pat", user: { id: 1, login: "octo", name: null }, box: await seal("ghp_fake", SECRET, "github-token"), savedAt: 1 }]);
  put("apiTokens", [{ id: "t_1", name: "check", repo: null, hash: "", createdAt: 1, lastUsedAt: null, allow: ["*"], text: true }]);
}
/** 設定を変えてデプロイし直す。保存と予約した alarm は残る */
export function redeploy(vars: Record<string, string>) {
  env = { ...env, ...vars };
  for (const n of nodes.values()) n.instance = new Workspace({ storage: storageOf(n), id: { name: n.name }, waitUntil: (p: Promise<unknown>) => void pendingWork.push(p) }, env);
}
export const put = (key: string, v: unknown, node = "main") => void nodeOf(node).store.set(key, structuredClone(v));
export const stored = <T>(key: string, node = "main") => structuredClone(nodes.get(node)?.store.get(key)) as T | undefined;
export const alarmOf = (node: string) => nodes.get(node)?.alarm ?? null;
/** Durable Object ごとの保存の全部 */
export const everyStore = () => Object.fromEntries([...nodes.values()].map((n) => [n.name, Object.fromEntries(n.store)]));
type Snapshot = { now: number; nodes: Record<string, { store: Record<string, unknown>; alarm: number | null }>; bucket: Record<string, string>; boxes: Record<string, Pick<Box, "up" | "home" | "boots" | "runFiles">> };
/**
 * 全部を1台にまとめていた最後の版（5ded176、台数の設定なし）が残した保存に、いまの版をデプロイした形にする（#96）。vars は Worker の変数。
 * stopped は run と会話とつなぎが終わって main が止まった後、running と task は run が動いていて次が並んでいる途中、
 * starting と launching は No project の会話から repo の会話を始めている途中。
 * repoQueued と repoOpening は、画面の「リポジトリを開く」を main で進めていた最後の版（e6563c9）が、main を起こしている途中と clone の途中（#97）。UUID は個人の値の検査に当たるので、番号だけを置いてある
 */
export async function upgradeFrom(scene: keyof typeof oneContainer, vars: Record<string, string> = {}) {
  await reset(vars);
  const s = JSON.parse(JSON.stringify(oneContainer[scene]).replace(/uuid:(\d{12})/g, "00000000-0000-4000-8000-$1")) as Snapshot;
  setNow(s.now);
  for (const [name, n] of Object.entries(s.nodes)) {
    const node = nodeOf(name);
    node.store.clear();
    for (const [k, v] of Object.entries(n.store)) node.store.set(k, v);
    node.alarm = n.alarm;
  }
  for (const [k, v] of Object.entries(s.bucket)) bucket.set(k, v);
  for (const [id, b] of Object.entries(s.boxes)) Object.assign(boxOf(id), b);
  ids = 1_000;
}
/** alarm が落ちた形にする */
export const dropAlarm = (node: string) => void (nodes.get(node)!.alarm = null);
export const phaseOf = (node: string) => stored<{ phase: string }>("session", node)?.phase ?? "none";

/** waitUntil に渡した仕事を、増えなくなるまで待つ */
export async function idle() {
  while (pendingWork.length) await Promise.allSettled(pendingWork.splice(0));
}
let fired = 0;
export async function countAlarms(f: () => Promise<void>) {
  const before = fired;
  await f();
  return fired - before;
}
/** 予約の一番早い alarm を1つ動かす。予約が無ければ false */
async function step(until: number): Promise<boolean> {
  const due = [...nodes.values()].filter((n) => n.alarm !== null).sort((a, b) => a.alarm! - b.alarm!)[0];
  if (!due || due.alarm! > until) return false;
  setNow(Math.max(now, due.alarm!));
  due.alarm = null;
  fired++;
  await due.instance.alarm();
  await idle();
  return true;
}
/** その時間だけ進め、届いた alarm を全部動かす。終わらない予約は投げる */
export async function pass(ms: number) {
  const end = now + ms;
  await idle();
  for (let i = 0; await step(end); i++) if (i > 5_000) throw new Error("alarms do not settle");
  setNow(Math.max(now, end));
}
/** 条件を満たすまで、alarm を1つずつ動かす */
export async function until(what: string, f: () => boolean, ms = 60 * MIN) {
  const end = now + ms;
  await idle();
  while (!f()) if (!(await step(end))) throw new Error(`${what}: not reached. ${[...nodes.values()].map((n) => `${n.name}=${phaseOf(n.name)}@${n.alarm}`).join(" ")} ${JSON.stringify(stored("log")).slice(0, 1500)}`);
}

type Api = {
  createRun(req: object, tokenId: string, key: string | null): Promise<{ status: number; run?: Run; error?: { code: string }; retryAfter?: number }>;
  sendMessage(id: string, text: string | null, tokenId: string, key: string | null): Promise<{ status: number; run?: Run; error?: { code: string } }>;
  cancelRun(id: string, tokenId: string): Promise<{ ok: boolean; run?: Run; error?: { code: string } }>;
  runOutput(id: string, tokenId: string): Promise<{ tail: string; bytes: number; truncated: boolean } | null>;
  start(apiOnly?: boolean): Promise<{ ok: boolean; error?: { code: string } }>;
  setKey(a: { kind: string; value: string }): Promise<void>;
  deleteKey(): Promise<void>;
  stop(reason?: string): Promise<{ ok: boolean }>;
  status(): Promise<{ phase: string; runContainers: number; usage: { usedMs: number } }>;
  setRepoEnv(repo: string, name: string, value: string): Promise<{ ok: boolean; continued: number }>;
  history(q: object): Promise<{ sessions: { threadId: string; container?: string; runId: string | null }[] }>;
};
export const api = stub("main") as unknown as Api;
/** 名前の Durable Object を、Worker から呼ぶ形で呼ぶ */
export const node = (name: string) => stub(name);
export const run = (id: string) => stored<Run>(`run:${id}`)!;
let issue = 0;
export async function post(n = ++issue): Promise<Run> {
  const r = await api.createRun({ repo: "octo/app", issue: n, source: null, model: null }, "t_1", null);
  if (r.status !== 202) throw new Error(JSON.stringify(r));
  return r.run!;
}
export const threadOf = (r: Run) => boxOf(r.container ?? "main").home.threads[r.threadId!];
