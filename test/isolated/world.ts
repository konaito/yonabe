// Durable Object と /api/runs の routes を、偽のストレージ、コンテナ、GitHub の上で動かす土台。
// mock.module は同じプロセスの試験の全部に効くので、test/runs-flow.test.ts が別のプロセスで流す
import { mock } from "bun:test";
import { Hono } from "hono";
import { seal } from "../../lib/crypto";

export const HOST = "https://yonabe.example.com";
const SECRET = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

export type Waiting = { head: Record<string, unknown>; items: Record<string, unknown>[]; requests: Record<string, unknown[]> };
export const t3 = {
  threads: 0,
  sent: [] as string[],
  view: {} as Waiting,
  failRequests: false,
  list: [] as Record<string, unknown>[],
  projects: [] as Record<string, unknown>[],
  heads: {} as Record<string, Record<string, unknown>>,
  reads: [] as string[],
  down: false,
};
/** 偽の state.mjs prune。reply が無い worktree は消せたことにする */
export const pruned = { calls: [] as string[], reply: {} as Record<string, unknown> };
export const comments: string[] = [];
/** 偽の container/task.mjs の read が返す状態 */
export const task = { seen: { state: "running", exitCode: null, signal: null, timedOut: false, stopped: false, lost: false, spawnError: null, bytes: 0, tail: "", startedAt: 1, endedAt: null } as Record<string, unknown> };
export const HEAD = "c".repeat(40);
export const logs: string[] = [];

const store = new Map<string, unknown>();
export const keys = () => [...store.keys()];
export const stored = (key: string) => structuredClone(store.get(key));
export const put = (key: string, v: unknown) => void store.set(key, structuredClone(v));
const storage = {
  get: async (k: string | string[]) => (Array.isArray(k) ? new Map(k.filter((x) => store.has(x)).map((x) => [x, stored(x)])) : stored(k)),
  put: async (k: string, v: unknown) => put(k, v),
  delete: async (k: string) => store.delete(k),
  list: async ({ prefix }: { prefix: string }) => new Map(keys().filter((k) => k.startsWith(prefix)).map((k) => [k, stored(k)])),
  getAlarm: async () => null,
  setAlarm: async () => {},
  deleteAlarm: async () => {},
};

const bytes = (s: string) => new TextEncoder().encode(s).buffer;
async function exec(argv: string[]) {
  const line = argv.join(" ");
  let out = "{}";
  if (line.includes("github.mjs open")) out = JSON.stringify({ path: "/home/node/work/octo/app", cloned: false, added: false });
  else if (line.includes("t3 thread start")) out = JSON.stringify({ threadId: `mcp:${++t3.threads}`, projectId: "p", runId: "run:1" });
  else if (line.includes("t3 thread send")) t3.sent.push(argv.at(-2)!);
  else if (line.includes("repo-env.mjs take")) out = "[]";
  else if (line.includes("state.mjs prune")) {
    pruned.calls.push(argv.slice(-2).join(" "));
    out = JSON.stringify(pruned.reply[argv.at(-1)!] ?? { removed: true });
  } else if (line.includes("task.mjs start")) out = JSON.stringify({ started: true });
  else if (line.includes("task.mjs read")) out = JSON.stringify(task.seen);
  return { exitCode: 0, stdout: bytes(out), stderr: new ArrayBuffer(0) };
}
function tool(name: string, args: Record<string, unknown>) {
  if (name === "t3_thread_list" && t3.down) return null;
  if (name === "t3_thread_list") return { threads: t3.list };
  if (name === "t3_project_list") return { projects: t3.projects };
  if (name === "t3_thread_read" && (args.threadId as string) in t3.heads) {
    t3.reads.push(args.threadId as string);
    return { thread: t3.heads[args.threadId as string] };
  }
  if (name === "t3_thread_read") {
    const items = t3.view.items.filter((i) => args.afterPosition === undefined || (i.position as number) > (args.afterPosition as number));
    return { thread: { ...t3.view.head, itemCount: t3.view.items.length, threadId: args.threadId }, items: args.view === "activity" ? items.slice(0, args.limit as number) : [] };
  }
  if (name === "t3_pending_request" && args.action === "read" && !t3.failRequests) return { requestId: args.requestId, questions: t3.view.requests[args.requestId as string] };
  return null;
}
async function mcp(req: Request) {
  const b = (await req.json()) as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
  const value = b.method === "tools/call" ? tool(b.params.name, b.params.arguments) : {};
  return Response.json({ jsonrpc: "2.0", id: b.id, result: value ? { structuredContent: value } : { isError: true, content: [{ text: "the request is gone" }] } });
}

let instance: unknown;
let Workspace: new (ctx: unknown, env: unknown) => unknown;
mock.module("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }));
mock.module("void/durable", () => ({ defineDurableObject: (d: { class: typeof Workspace }) => ((Workspace = d.class), { get: () => instance }) }));
mock.module("void/storage", () => ({ createStorage: () => ({}) }));
mock.module("void/sandbox", () => ({ VoidPlatformSandbox: class {}, getSandbox: async () => ({ running: async () => true, run: exec, fetch: (_port: number, req: Request) => mcp(req), files: { writeFile: async () => {} } }) }));

const api: Record<string, unknown> = {
  "/repos/octo/app": { full_name: "octo/app", private: true, default_branch: "main", archived: false },
  "/repos/octo/app/pulls": [],
  "/repos/octo/app/branches/main": { name: "main", commit: { sha: HEAD } },
  "/repos/octo/app/contents/.action/tasks.json": { type: "file", encoding: "base64", content: btoa(JSON.stringify({ tasks: { report: { command: ["true"], timeoutMinutes: 5 } } })) },
};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const path = new URL(req.url).pathname;
  if (req.method === "POST" && path.endsWith("/comments")) {
    comments.push(await req.text());
    return Response.json({ id: 1 }, { status: 201 });
  }
  const n = /^\/repos\/octo\/app\/issues\/(\d+)$/.exec(path)?.[1];
  if (n) return Response.json({ number: Number(n), title: `issue ${n}`, body: "b", state: "open", comments: 0, author_association: "OWNER", user: { login: "octo" } });
  return path in api ? Response.json(api[path]) : Response.json({ message: "Not Found" }, { status: 404 });
}) as typeof fetch;
for (const level of ["log", "warn", "error"] as const) console[level] = (...a: unknown[]) => void logs.push(a.map(String).join(" "));

await import("../../durable-objects/workspace");
type Api = { createApiToken(name: string, repo: null, allow: string[], text: boolean): Promise<{ ok: true; value: string }>; runTick(): Promise<boolean>; history(q: object): Promise<unknown>; status(): Promise<unknown> };
export const workspace = new Workspace!({ storage, waitUntil: () => {} }, { AGENT_CLOUD_SECRET: SECRET }) as Api;
instance = workspace;

put("session", { id: "s", phase: "running", startedAt: Date.now(), lastTurnAt: Date.now(), turnActive: false, savedAt: Date.now(), marks: {}, tries: 0 });
put("githubTokens", [{ owner: null, kind: "pat", user: { id: 1, login: "octo", name: null }, box: await seal("ghp_fake", SECRET, "github-token"), savedAt: 1 }]);
put("mcpToken", await seal("reader", SECRET, "t3-mcp"));
const token = (await workspace.createApiToken("check", null, ["*"], true)).value;

const app = new Hono();
app.post("/api/runs", (await import("../../routes/api/runs")).POST as never);
app.get("/api/runs", (await import("../../routes/api/runs")).GET as never);
app.get("/api/runs/:id", (await import("../../routes/api/runs/[id]")).GET as never);
app.post("/api/runs/:id/messages", (await import("../../routes/api/runs/[id]/messages")).POST as never);
export async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(`${HOST}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: (await res.json()) as any };
}
