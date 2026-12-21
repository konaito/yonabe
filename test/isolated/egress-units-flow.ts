// GitHub への要求に値を付ける範囲を、Sandbox が付ける props から lib/egress の中継と台帳の Durable Object まで通して見る（#65）
import { beforeEach, expect, test } from "bun:test";
import { api, boxOf, clock, endTurn, github, node, phaseOf, post, put, reset, run, stored, threadOf, until, upgradeFrom, type Thread } from "./cluster";
import type { Run } from "../../lib/runs";

const { egressFrom, egressProps, githubPlaceholder, relay } = await import("../../lib/egress");
const { containerIdOf } = await import("../../lib/runs");
type Secrets = Awaited<ReturnType<Parameters<typeof relay>[2]>>;
type From = Parameters<typeof relay>[1];

const ledger = node("main") as unknown as {
  egressSecrets(f: From): Promise<Secrets>;
  startEnvironment(env: string): Promise<{ ok: boolean }>;
  startUnit(id: string): Promise<{ ok: boolean }>;
};
const TOKEN = "ghp_fake";
const basic = (pass: string) => `Basic ${btoa(`x-access-token:${pass}`)}`;

const base = globalThis.fetch;
let seen: Request[] | null = null;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (seen) seen.push(new Request(input, init));
  return seen ? new Response("upstream") : base(input, init);
}) as typeof fetch;

/** container が undefined なら、名前を読めなかった Sandbox の props になる */
async function through(container: string | undefined, url: string, method = "GET") {
  seen = [];
  try {
    const req = new Request(url, { method, body: method === "GET" ? undefined : "x", headers: { authorization: basic(githubPlaceholder(null)) } });
    const res = await relay(req, egressFrom(egressProps(container))!, (f) => ledger.egressSecrets(f), async (_t, ids) => ids.map(() => null));
    if (res.status === 403) return seen.length ? "sent?" : "refused";
    return seen[0].headers.get("authorization") === basic(TOKEN) ? "token" : "none";
  } finally {
    seen = null;
  }
}
const PUSH_APP = "https://github.com/octo/app.git/git-receive-pack";
const PUSH_OTHER = "https://github.com/octo/other.git/git-receive-pack";
const CLONE_LIB = "https://github.com/someone/lib.git/info/refs?service=git-upload-pack";
const checks = async (c: string | undefined) => [await through(c, PUSH_APP, "POST"), await through(c, PUSH_OTHER, "POST"), await through(c, CLONE_LIB)];

const units = () => Object.keys(stored<Record<string, unknown>>("boxes") ?? {});
const running = (id: string) => until(`${id} running`, () => run(id).state === "running");
async function finish(r: Run) {
  const pr = 100 + github.pulls.length;
  github.pulls.push({ number: pr, branch: run(r.id).branch });
  endTurn(threadOf(run(r.id)));
  await until(`${r.id} ended`, () => !["queued", "starting", "running"].includes(run(r.id).state));
  return pr;
}
async function prRun(pr: number, fresh: boolean) {
  const r = await api.createRun({ repo: "octo/app", pr, text: "add a test", new: fresh, source: null, model: null }, "t_1", null);
  if (r.status !== 202) throw new Error(JSON.stringify(r));
  return r.run!;
}
const stopped = (id: string) => until(`${id} stopped`, () => phaseOf(`container:${id}`) === "stopped" && !units().includes(id));

beforeEach(async () => {
  await reset({ MAX_CONTAINERS: "3" });
});

test("run の台は、その run の repo に絞る。台帳は台を決めたときに対応を書き、続きの run と人が開いた台も同じ範囲になる", async () => {
  const r = await post();
  expect(r.container).toBe(containerIdOf(r.id));
  expect(stored(`unitRepo:${r.container}`)).toEqual({ repo: "octo/app" });
  await running(r.id);
  expect(await ledger.egressSecrets({ container: r.container! })).toEqual({ claude: null, github: [{ owner: null, token: TOKEN }], scope: { repo: "octo/app" } });
  expect(await checks(r.container)).toEqual(["token", "refused", "none"]);

  const pr = await finish(r);
  await stopped(r.container!);
  expect(await ledger.startEnvironment(boxOf(r.container!).home.environment)).toEqual({ ok: true });
  await until("unit opened", () => phaseOf(`container:${r.container}`) === "running");
  expect(await checks(r.container)).toEqual(["token", "refused", "none"]);

  const next = await prRun(pr, false);
  expect(next.container).toBe(r.container);
  expect(stored(`unitRepo:${r.container}`)).toEqual({ repo: "octo/app" });
  expect(stored(`unitRepo:${containerIdOf(next.id)}`)).toBeUndefined();
  await running(next.id);
  expect(await checks(r.container)).toEqual(["token", "refused", "none"]);
});

test("会話の無い PR への \"new\": true の run は新しい台で始まり、その run の repo を台の対応に書く", async () => {
  github.pulls.push({ number: 500, branch: "from-someone" });
  const fresh = await prRun(500, true);
  expect(fresh.kind).toBe("pr");
  expect(fresh.container).toBe(containerIdOf(fresh.id));
  expect(stored(`unitRepo:${fresh.container}`)).toEqual({ repo: "octo/app" });
  await running(fresh.id);
  expect(await checks(fresh.container)).toEqual(["token", "refused", "none"]);
});

test("この版より前にできた run の台は、最初の run から1回だけ決めて書く。対応の決まらない台には値を付けない", async () => {
  const r = await post();
  await running(r.id);
  put(`unitRepo:${r.container}`, undefined);
  expect(await checks(r.container)).toEqual(["token", "refused", "none"]);
  expect(stored(`unitRepo:${r.container}`)).toEqual({ repo: "octo/app" });

  expect((await ledger.startUnit("chat-1")).ok).toBe(true);
  expect(await ledger.egressSecrets({ container: "chat-1" })).toEqual({ claude: null, github: [], scope: { repo: null } });
  expect(await checks("chat-1")).toEqual(["refused", "refused", "none"]);
  expect(await ledger.egressSecrets({ container: "run-zzz" })).toEqual({ claude: null, github: [], scope: { repo: null } });
  expect(stored("unitRepo:chat-1")).toBeUndefined();
});

test("main と id の読めない要求には、台数が2以上でも全部のトークンを返し、行き先を照合しない", async () => {
  const r = await post();
  await running(r.id);
  for (const c of ["main", null]) expect(await ledger.egressSecrets({ container: c })).toEqual({ claude: null, github: [{ owner: null, token: TOKEN }] });
  expect(await checks("main")).toEqual(["token", "token", "token"]);
  expect(await checks(undefined)).toEqual(["token", "token", "token"]);
});

test("上げる前から main で動いている run には、台の対応を書かない。main からの要求は今までどおり（#96）", async () => {
  await upgradeFrom("running");
  const r = stored<string[]>("runIds")!.map(run).find((x) => x.state === "running")!;
  expect(r.container).toBeUndefined();
  expect(await ledger.egressSecrets({ container: "main" })).toEqual({ claude: null, github: [{ owner: null, token: TOKEN }] });
  expect(await checks("main")).toEqual(["token", "token", "token"]);
  expect(stored(`unitRepo:${containerIdOf(r.id)}`)).toBeUndefined();
});

test("No project の会話から起こした会話の台は、つなぎを作るときにつなぎの repo を書き、その repo に絞る（#63）", async () => {
  expect((await api.start()).ok).toBe(true);
  await until("main running", () => phaseOf("main") === "running");
  const src = "t-src";
  const said: Thread = {
    threadId: src, title: "続き", branch: "", status: "completed", runCount: 1, reply: "", failure: "", sent: [], killed: 0, updatedAt: clock(), project: "scratch", worktree: "/home/node/.t3/scratch/2026-12-18-chat-0001",
    messages: [{ type: "user_message", text: "ShopApp の続きをやろう", position: 0 }, { type: "assistant_message", text: "octo/app のことだと判断しました。", position: 1 }],
  };
  boxOf("main").home.threads[src] = said;
  boxOf("main").starts.push({ repo: "octo/app", reason: "題が一致した", thread: src });
  await (api as unknown as { linkOf(thread: string): Promise<unknown> }).linkOf(src);
  const id = (stored<string[]>(`linkBy:${src}`) ?? [])[0];
  const unit = stored<{ container?: string }>(`link:${id}`)?.container;
  expect(unit).toMatch(/^chat-/);
  expect(stored(`unitRepo:${unit}`)).toEqual({ repo: "octo/app" });
  await until("link ready", () => stored<{ state: string }>(`link:${id}`)?.state === "ready");
  expect(await ledger.egressSecrets({ container: unit! })).toEqual({ claude: null, github: [{ owner: null, token: TOKEN }], scope: { repo: "octo/app" } });
  expect(await checks(unit)).toEqual(["token", "refused", "none"]);
});
