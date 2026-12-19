// 台帳（lib/fleet.ts）と main 以外の台（lib/box.ts）を、偽物のコンテナと保存でつないで確かめる（#32、docs/10-containers.md）
import { beforeEach, expect, mock, test } from "bun:test";

const bucket = new Map<string, string>();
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
(globalThis as { FixedLengthStream?: unknown }).FixedLengthStream ??= class extends TransformStream {
  constructor(_n: number) {
    super();
  }
};

const { Lifecycle } = await import("../lib/lifecycle");
const { Box, UnitHost, roleOf } = await import("../lib/box");
const { Backups } = await import("../lib/backup");
const { Fleet, admit, afterCheck, isUnitId, recordEnvironment, settle, staleUnits, usedBy } = await import("../lib/fleet");
const { readLimits, containerLimit } = await import("../lib/limits");
const { seal } = await import("../lib/crypto");
const { ingest } = await import("../lib/history");
const { AppError, msg } = await import("../lib/messages");
type HistorySession = import("../lib/history").Session;
type T3Thread = import("../lib/history").T3Thread;
type Payload = import("../lib/box").Payload;
type LedgerApi = import("../lib/box").LedgerApi;
type UnitApi = import("../lib/box").UnitApi;
type Session = import("../lib/lifecycle").Session;
type Container = import("../lib/container").Container;

const MIN = 60_000;
const H = 3_600_000;
const SECRET = btoa("k".repeat(32));
const env = { AGENT_CLOUD_SECRET: SECRET, STORAGE: {} as R2Bucket };
let now: number;
const realNow = Date.now;

function fakeStorage() {
  const m = new Map<string, unknown>();
  let alarm: number | null = null;
  const ops: string[] = [];
  const storage = {
    get: async (k: string) => (ops.push(`get ${k}`), await Promise.resolve(), structuredClone(m.get(k))),
    put: async (k: string, v: unknown) => void (ops.push(`put ${k}`), await Promise.resolve(), m.set(k, structuredClone(v))),
    delete: async (k: string) => (ops.push(`delete ${k}`), m.delete(k)),
    setAlarm: async (t: number) => void (ops.push("setAlarm"), (alarm = t)),
    getAlarm: async () => alarm,
    deleteAlarm: async () => void (ops.push("deleteAlarm"), (alarm = null)),
  } as unknown as DurableObjectStorage;
  return { m, ops, storage, peek: () => alarm, take: () => [alarm, (alarm = null)][0] };
}
type Kv = ReturnType<typeof fakeStorage>;
const ctxOf = (kv: Kv) => ({ storage: kv.storage, waitUntil: () => {} }) as unknown as DurableObjectState;

/** 台ごとの偽物のコンテナ。保存した中身は id と回数で決まる */
type Fake = {
  calls: string[]; up: boolean; saves: number; env: string; fail: Set<string>; threads: T3Thread[]; details: Record<string, T3Thread>; active: number; during: Record<string, () => Promise<unknown>>;
  /** t3 の記録の最後のターンの時刻（#72） */
  latest?: number;
  /** applyT3Defaults に渡した main の Providers */
  providers?: unknown;
  /** startT3 に渡した、入口（main）かどうか（#71） */
  entrance?: unknown;
};
const fakes = new Map<string, Fake>();
function fakeContainer(id: string, f: Fake = { calls: [], up: false, saves: 0, env: `env-${id}`, fail: new Set(), threads: [], details: {}, active: 0, during: {} }): Container {
  fakes.set(id, f);
  const call = async (name: string) => {
    f.calls.push(name);
    const during = f.during[name];
    delete f.during[name];
    await during?.();
    if (f.fail.has(name)) throw new Error(`${name} failed`);
  };
  return {
    running: async () => (await call("running"), f.up),
    destroy: async () => void (await call("destroy"), (f.up = false)),
    boot: async () => void (await call("boot"), (f.up = true)),
    trustEgressCa: async () => void (await call("trustEgressCa")),
    restore: async (body: ReadableStream) => void (await call(`restore ${await new Response(body).text()}`)),
    applyGitHub: async () => void (await call("applyGitHub")),
    applyMcp: async () => void (await call("applyMcp")),
    clearRepoEnv: async () => (await call("clearRepoEnv"), { cleared: true }),
    putRepoEnv: async () => (await call("putRepoEnv"), { names: 1 }),
    applyT3Defaults: async (_model: string, _prev: string | null, providers?: unknown) => (await call("applyT3Defaults"), (f.providers = providers), { written: true, current: null, disabled: [] }),
    startT3: async (_auth: unknown, entrance?: unknown) => void (await call("startT3"), (f.entrance = entrance)),
    waitForT3: async () => void (await call("waitForT3")),
    issueBearer: async () => (await call("issueBearer"), "bearer-1"),
    bearerWorks: async () => (await call("bearerWorks"), true),
    environmentId: async () => (await call("environmentId"), f.env),
    turns: async () => (await call("turns"), { active: f.active, waiting: 0, completed: 0, failed: 0, latestTurnAt: f.latest }),
    stopT3: async () => void (await call("stopT3")),
    save: async () => (await call("save"), f.saves++, { path: "/tmp/save.bin", size: `state-${id}-${f.saves}`.length, ms: 1, live: false }),
    readSaved: async () => (await call("readSaved"), new Blob([`state-${id}-${f.saves}`]).stream()),
    issueMcpToken: async () => (await call("issueMcpToken"), `mcp-${id}`),
    mcpTool: async (token: string, name: string, args: { threadId?: string }) => {
      await call(`${name}${args.threadId ? ` ${args.threadId}` : ""}`);
      if (token !== `mcp-${id}`) throw new AppError(msg("t3_mcp_unauthorized"));
      if (name === "t3_thread_list") return { threads: f.threads, nextCursor: null };
      if (name === "t3_project_list") return { projects: [{ id: "p", repositoryIdentity: { provider: "github", owner: "octo", name: id } }] };
      return { thread: f.details[args.threadId!] };
    },
  } as unknown as Container;
}

/** 台帳の側。durable-objects/workspace.ts の unit* と同じに、Fleet に渡す */
let ledgerKv: Kv;
let fleet: InstanceType<typeof Fleet>;
let notes: { event: string; [k: string]: unknown }[];
let ledgerDown: boolean;
let max: number;
const hosts = new Map<string, { kv: Kv; host: InstanceType<typeof UnitHost> }>();
let unreachable: Set<string>;
let refused: Set<string>;
let beforeStart: (() => Promise<unknown>) | undefined;
let linkAsks: string[];
let afterClosed: (() => Promise<unknown>) | undefined;
let history: Map<string, HistorySession>;

function ledgerApi(): LedgerApi {
  const up = <T>(f: () => Promise<T>) => {
    if (ledgerDown) return Promise.reject(new Error("ledger unreachable"));
    return f();
  };
  return {
    unitRunFiles: async () => ({}),
    unitEnvReports: async () => {},
    unitRun: async (_id, _s, op) => (op === "look" ? { holding: false, running: [] } : null),
    unitRead: (id, key) => up(async () => (await fleet.known(id), ledgerKv.m.get(key))),
    unitPayload: (id, what) =>
      up(async (): Promise<Payload> => {
        await fleet.known(id);
        if (what === "github") return { what, github: { default: null, tokens: [] } };
        if (what === "mcp") return { what, names: [] };
        return { what, repos: [{ repo: "octo/app", vars: { A: "b" } }], clear: true, strict: false };
      }),
    unitBeat: (id, s) => up(() => fleet.beat(id, s)),
    unitReady: (id, s, e) => up(() => fleet.ready(id, s, e)),
    unitClosed: (id, s, ms) =>
      up(async () => {
        await fleet.closed(id, s, ms);
        await afterClosed?.();
      }),
    unitNote: (id, event, data) => up(async () => void notes.push({ event, container: id, ...data })),
    unitModel: () => up(async () => "claude-opus-5-5"),
    unitLinkWork: (id) => up(async () => (linkAsks.push(id), null)),
    unitLinkDone: () => up(async () => {}),
    unitSessions: (id, s, batch) =>
      up(async () => {
        await fleet.known(id, s);
        const r = ingest({ list: { ...batch.list, container: id }, details: batch.details, prev: history, now, max: 30, runOf: () => undefined });
        for (const x of r.put) history.set(x.threadId, x);
        return { read: r.read };
      }),
  };
}
function hostOf(id: string, name: string | undefined = `container:${id}`) {
  let h = hosts.get(id);
  if (!h) {
    const kv = fakeStorage();
    h = { kv, host: new UnitHost(kv.storage, name, (x) => new Box(ctxOf(kv), env, x, fakeContainer(x), ledgerApi())) };
    hosts.set(id, h);
  }
  return h;
}
function unitApi(id: string): UnitApi {
  const h = () => {
    if (unreachable.has(id)) throw new Error("unit unreachable");
    return hostOf(id).host;
  };
  return {
    unitStart: async (a) => {
      await beforeStart?.();
      return refused.has(id) ? { ok: false, error: { code: "disabled" } } : h().start(a);
    },
    unitStop: async (r) => h().stop(r),
    unitCheck: async () => h().check(),
    unitApply: async (p) => h().apply(p),
    unitWake: async () => h().wake(),
    unitStopThread: async (t) => h().stopThread(t),
    unitCleanTask: async (r) => h().cleanTask(r),
    unitAccess: async () => h().access(),
    unitSuspect: async () => h().suspect(),
    unitOpen: async () => h().open(),
    unitView: async () => h().view(),
    unitLinkReady: async () => h().linkReady(),
    unitThreadView: async (t, b, br) => h().threadView(t, b, br),
  };
}
const unitKv = (id: string) => hostOf(id).kv;
const session = async (id: string) => unitKv(id).m.get("session") as Session | undefined;
const phase = async (id: string) => (await session(id))?.phase;
/** 台の alarm を1回動かす。予約が無ければ投げる */
async function alarm(id: string) {
  const at = unitKv(id).take();
  if (at === null) throw new Error(`no alarm for ${id}`);
  if (at > now) now = at;
  await hostOf(id).host.alarm(async () => {
    throw new Error("main alarm");
  });
}
/** 止め終えるまで alarm を動かす */
async function settleUnit(id: string) {
  for (let i = 0; i < 20 && unitKv(id).peek() !== null && (await phase(id)) !== "stopped"; i++) await alarm(id);
}
const mainRunning = (startedAt = now) => ledgerKv.m.set("session", { id: "m", phase: "running", startedAt, lastTurnAt: startedAt, turnActive: false, savedAt: startedAt, marks: {}, tries: 0 } satisfies Session);

beforeEach(() => {
  bucket.clear();
  fakes.clear();
  hosts.clear();
  unreachable = new Set();
  refused = new Set();
  history = new Map();
  beforeStart = undefined;
  afterClosed = undefined;
  linkAsks = [];
  notes = [];
  ledgerDown = false;
  max = 1;
  now = Date.UTC(2026, 11, 1);
  Date.now = () => now;
  ledgerKv = fakeStorage();
  fleet = new Fleet({
    kv: ledgerKv.storage,
    limits: async () => readLimits({}),
    main: async () => ledgerKv.m.get("session") as Session | undefined,
    get max() {
      return max;
    },
    unit: unitApi,
    note: async (event, data) => void notes.push({ event, ...data }),
    stopped: async () => {},
    waitUntil: () => {},
  });
});
const restore = () => {
  Date.now = realNow;
};

// ---- 台帳か台かの見分け

test("見分けは container のキーで決め、名前が読めて食い違えば断る。キーも名前も無ければ main", () => {
  expect(roleOf(undefined, undefined)).toEqual({ kind: "main" });
  expect(roleOf("main", undefined)).toEqual({ kind: "main" });
  expect(roleOf("container:a", undefined)).toEqual({ kind: "fresh", id: "a" });
  expect(roleOf("container:a", "a")).toEqual({ kind: "unit", id: "a" });
  expect(roleOf(undefined, "a")).toEqual({ kind: "unit", id: "a" });
  for (const [name, key] of [
    ["main", "a"],
    ["container:b", "a"],
    ["other", undefined],
    ["container:main", undefined],
    ["container:A", undefined],
    [undefined, "main"],
  ] as const)
    expect(roleOf(name, key).kind).toBe("refuse");
});

test("main と、名前の読めない Durable Object に start が来ても、container のキーを書かずに断る", async () => {
  const limits = readLimits({});
  for (const name of ["main", undefined]) {
    const kv = fakeStorage();
    const host = new UnitHost(kv.storage, name, () => {
      throw new Error("must not make a box");
    });
    await expect(host.start({ id: "a", session: "s", apiOnly: false, limits, used: 0 })).rejects.toThrow("not the unit a");
    expect(kv.m.has("container")).toBe(false);
    expect(kv.peek()).toBeNull();
  }
});

test("台は最初の start で、alarm を予約する前に自分の id を container に書く", async () => {
  try {
    expect(await fleet.start("a")).toEqual({ ok: true });
    const ops = unitKv("a").ops;
    expect(ops.indexOf("put container")).toBeGreaterThan(-1);
    expect(ops.indexOf("put container")).toBeLessThan(ops.indexOf("setAlarm"));
    expect(unitKv("a").m.get("container")).toBe("a");
  } finally {
    restore();
  }
});

test("start の前に alarm だけが来た Durable Object は、main のコンテナにも workspaces/main/ にも触らない", async () => {
  try {
    for (const name of [undefined, "container:a"]) {
      const kv = fakeStorage();
      const main = fakeContainer("main");
      const life = new Lifecycle(ctxOf(kv), env, main, new Proxy({} as ConstructorParameters<typeof Lifecycle>[3], { get: () => async () => undefined }), {
        id: "main",
        read: async () => undefined,
        used: async () => 0,
        beat: async () => null,
        ready: async () => null,
        closed: async () => {},
        strayCheck: true,
      });
      const host = new UnitHost(kv.storage, name, () => {
        throw new Error("must not make a box");
      });
      await host.alarm(() => life.alarm());
      expect([name, fakes.get("main")!.calls]).toEqual([name, []]);
      expect([...bucket.keys()]).toEqual([]);
      expect(kv.ops.filter((o) => !o.startsWith("get "))).toEqual([]);
      expect(kv.peek()).toBeNull();
    }
  } finally {
    restore();
  }
});

// ---- 起動を許す判断

test("上限1では、main が動いていれば台を断り、台が動いていれば main を断る", async () => {
  try {
    mainRunning();
    expect(await fleet.start("a")).toEqual({ ok: false, error: { code: "container_limit", args: { max: 1 } } });
    expect(ledgerKv.m.has("boxes")).toBe(false);
    expect(hosts.has("a")).toBe(false);
    ledgerKv.m.delete("session");
    expect(await fleet.start("a")).toEqual({ ok: true });
    const m = await fleet.serial(() => fleet.admission("main"));
    expect(m.ok ? null : m.error).toEqual({ code: "container_limit", args: { max: 1 } });
    expect(await fleet.start("b")).toEqual({ ok: false, error: { code: "container_limit", args: { max: 1 } } });
    expect(await fleet.start("a")).toEqual({ ok: true });
    expect(Object.keys(ledgerKv.m.get("boxes") as object)).toEqual(["a"]);
  } finally {
    restore();
  }
});

test("残り1枠に同時に2つ頼んでも、通るのは1つだけ", async () => {
  try {
    max = 2;
    mainRunning();
    const r = await Promise.all([fleet.start("a"), fleet.start("b")]);
    expect(r.filter((x) => x.ok).length).toBe(1);
    expect(Object.keys(ledgerKv.m.get("boxes") as object).length).toBe(1);
  } finally {
    restore();
  }
});

test("月の時間は、保存した合計と、動いている全部の台の経過を足して数える", async () => {
  try {
    max = 3;
    const l = readLimits({});
    const usage = { month: "2026-12", ms: 30 * H };
    const units = { a: { session: "s", startedAt: now - 4 * H, seenAt: now } };
    const main = { id: "m", phase: "running", startedAt: now - 5 * H, lastTurnAt: now, turnActive: false, savedAt: now, marks: {}, tries: 0 } satisfies Session;
    expect(usedBy({ now, usage, main, units })).toBe(39 * H);
    expect(usedBy({ now, usage, main, units, except: "a" })).toBe(35 * H);
    expect(admit({ id: "b", now, usage, main, units, limits: l, max }).ok).toBe(true);
    expect(admit({ id: "b", now: now + H, usage, main, units, limits: l, max })).toEqual({ ok: false, error: { code: "month_limit", args: { hours: 40 } } });
    expect(admit({ id: "b", now, usage, main, units, limits: { ...l, disabled: true }, max })).toEqual({ ok: false, error: { code: "disabled" } });
    expect(admit({ id: "a", now: now + H, usage, main, units, limits: l, max })).toEqual({ ok: true, running: true });
  } finally {
    restore();
  }
});

test("台の id は小文字、数字、ハイフンの63文字までで、main は使えない", async () => {
  for (const id of ["a", "repo-1", "x".repeat(63)]) expect(isUnitId(id)).toBe(true);
  for (const id of ["", "main", "A", "-a", "a_b", "x".repeat(64), "container:a"]) expect(isUnitId(id)).toBe(false);
  expect(await fleet.start("Main")).toEqual({ ok: false, error: { code: "container_id_invalid" } });
  expect(containerLimit({})).toBe(1);
  expect(containerLimit({ MAX_CONTAINERS: "3" })).toBe(3);
  for (const v of ["0", "-2", "x", "0.5"]) expect(containerLimit({ MAX_CONTAINERS: v })).toBe(1);
});

// ---- 2台を起こして止める

async function bootUnit(id: string) {
  expect(await fleet.start(id)).toEqual({ ok: true });
  await alarm(id);
  expect(await phase(id)).toBe("running");
}

test("2台を起こし、片方を止めても、もう片方は動き続ける。時間は止めた台の分だけ足す", async () => {
  try {
    max = 2;
    await bootUnit("a");
    await bootUnit("b");
    expect(fakes.get("a")!.calls).toEqual(["running", "boot", "trustEgressCa", "applyGitHub", "applyMcp", "clearRepoEnv", "putRepoEnv", "applyT3Defaults", "startT3", "waitForT3", "issueBearer", "bearerWorks", "environmentId"]);
    expect(ledgerKv.m.get("environments")).toEqual({ "env-a": "a", "env-b": "b" });
    now += 10 * MIN;
    expect(await fleet.stop("a", "user")).toBe(true);
    await settleUnit("a");
    expect(await phase("a")).toBe("stopped");
    expect(Object.keys(ledgerKv.m.get("boxes") as object)).toEqual(["b"]);
    expect(ledgerKv.m.get("usage")).toEqual({ month: "2026-12", ms: 10 * MIN });
    expect(await fleet.closed("a", (await session("a"))!.id, 10 * MIN)).toBeUndefined();
    expect(ledgerKv.m.get("usage")).toEqual({ month: "2026-12", ms: 10 * MIN });
    await alarm("b");
    expect(await phase("b")).toBe("running");
    expect(fakes.get("b")!.up).toBe(true);
    expect((ledgerKv.m.get("boxes") as Record<string, { seenAt: number }>).b.seenAt).toBe(now);
  } finally {
    restore();
  }
});

test("main 以外の台は、t3 を入口でないものとして起こす（#71）", async () => {
  try {
    max = 2;
    await bootUnit("a");
    expect(fakes.get("a")!.entrance).toBe(false);
  } finally {
    restore();
  }
});

test("退避はそれぞれの workspaces/<id>/ に置き、起こし直すと自分の退避だけを戻す", async () => {
  try {
    max = 2;
    await bootUnit("a");
    await bootUnit("b");
    for (const id of ["a", "b"]) {
      await fleet.stop(id, "user");
      await settleUnit(id);
    }
    expect([...bucket.keys()].sort()).toEqual(["workspaces/a/2026-12-01T00:00:00.000Z.bin", "workspaces/b/2026-12-01T00:00:00.000Z.bin"]);
    fakes.get("a")!.calls = [];
    await bootUnit("a");
    expect(fakes.get("a")!.calls.filter((c) => c.startsWith("restore"))).toEqual(["restore state-a-1"]);
  } finally {
    restore();
  }
});

test("別の台の名前の退避は戻さない。workspaces/ の外の名前は main の古い退避として戻す", async () => {
  bucket.set("workspaces/b/x.bin", "state-b");
  bucket.set("old/x.bin", "state-old");
  const keyBox = await seal(btoa("x".repeat(32)), SECRET, "backup-key");
  const run = async (id: string, object: string) => {
    const kv = fakeStorage();
    kv.m.set("backups", [{ object, keyBox, size: 7, at: 1, live: false }]);
    const c = fakeContainer(id);
    const b = new Backups(kv.storage, env, id, c, async () => {});
    const r = await b.restoreLatest().catch((e: Error) => e.message);
    return [r, fakes.get(id)!.calls];
  };
  expect(await run("a", "workspaces/b/x.bin")).toEqual(["Could not restore any backup (tried 1): Backup workspaces/b/x.bin belongs to another container", []]);
  expect(await run("main", "old/x.bin")).toEqual([1, ["restore state-old"]]);
});

test("main 以外の台は、workspaces/ の外の名前の退避も戻さない（#44）", async () => {
  bucket.set("old/x.bin", "state-old");
  const kv = fakeStorage();
  kv.m.set("backups", [{ object: "old/x.bin", keyBox: await seal(btoa("x".repeat(32)), SECRET, "backup-key"), size: 9, at: 1, live: false }]);
  const b = new Backups(kv.storage, env, "a", fakeContainer("a"), async () => {});
  expect(await b.restoreLatest().catch((e: Error) => e.message)).toBe("Could not restore any backup (tried 1): Backup old/x.bin belongs to another container");
  expect(fakes.get("a")!.calls).toEqual([]);
});

test("戻さなかった別の台の退避は、控えから外すが、R2 からは消さない（#44）", async () => {
  try {
    bucket.set("workspaces/b/x.bin", "state-b");
    bucket.set("old/x.bin", "state-old");
    bucket.set("workspaces/a/y.bin", "state-a");
    const keyBox = await seal(btoa("x".repeat(32)), SECRET, "backup-key");
    const kv = fakeStorage();
    kv.m.set("backups", [
      { object: "workspaces/b/x.bin", keyBox, size: 7, at: 3, live: false },
      { object: "old/x.bin", keyBox, size: 9, at: 2, live: false },
      { object: "workspaces/a/y.bin", keyBox, size: 7, at: 1, live: false },
    ]);
    const b = new Backups(kv.storage, env, "a", fakeContainer("a"), async () => {});
    expect(await b.restoreLatest()).toBe(1);
    await b.saveTo(false);
    expect([...bucket.keys()].sort()).toEqual(["old/x.bin", "workspaces/a/2026-12-01T00:00:00.000Z.bin", "workspaces/a/y.bin", "workspaces/b/x.bin"]);
    expect((kv.m.get("backups") as { object: string }[]).map((x) => x.object)).toEqual(["workspaces/a/2026-12-01T00:00:00.000Z.bin", "workspaces/a/y.bin"]);
  } finally {
    restore();
  }
});

// ---- 止め終えた台に残すもの（前の版に戻す前提）

test("止め終えた台には、動いている session も alarm も残らない。止めている途中にもう一度止めても同じ", async () => {
  try {
    max = 2;
    await bootUnit("a");
    expect(await fleet.stop("a", "user")).toBe(true);
    // 走っている alarm の中からは getAlarm() が null に見える。その間に台帳がもう一度止める
    unitKv("a").take();
    expect(await fleet.stop("a", "user")).toBe(true);
    await hostOf("a").host.alarm(async () => {});
    expect(await phase("a")).toBe("stopped");
    expect(unitKv("a").peek()).toBeNull();
    expect(await hostOf("a").host.check()).toEqual({ phase: "stopped", session: expect.any(String), unsettled: null });
    expect(unitKv("a").peek()).toBeNull();
  } finally {
    restore();
  }
});

test("どの止まり方でも、止め終えた台に alarm を残さない", async () => {
  try {
    max = 5;
    const cases: [string, () => Promise<void>][] = [
      ["idle", async () => void (now += 16 * MIN)],
      ["max-session", async () => void (now += 6 * H)],
      ["boot-failed", async () => void fakes.get("boot-failed")!.fail.add("waitForT3")],
      ["key-changed", async () => void (await hostOf("key-changed").host.apply({ what: "github", github: { default: null, tokens: [] } }))],
    ];
    for (const [id, cause] of cases) {
      expect(await fleet.start(id)).toEqual({ ok: true });
      if (id === "boot-failed") await cause();
      await alarm(id);
      if (id === "key-changed") fakes.get(id)!.fail.add("applyGitHub");
      if (id !== "boot-failed") await cause();
      await settleUnit(id);
      expect([id, await phase(id), (await session(id))?.reason, unitKv(id).peek()]).toEqual([id, "stopped", id, null]);
    }
    expect(ledgerKv.m.has("boxes")).toBe(false);
  } finally {
    restore();
  }
});

// ---- 見回りの間に始まって終わったターン（#72）

for (const [id, kind] of [["a", "人が開いた台"], ["chat-x", "会話の台"]] as const)
  test(`${kind}も、見回りの間に始まって終わったターンから IDLE_MINUTES までは止めない（#72）`, async () => {
    try {
      max = 2;
      await bootUnit(id);
      for (let i = 0; i < 5; i++) await alarm(id);
      const turnAt = now + 30_000;
      fakes.get(id)!.latest = turnAt;
      let stoppedAt = 0;
      for (let i = 0; i < 60 && !stoppedAt; i++) {
        await alarm(id);
        if ((await phase(id)) !== "running") stoppedAt = now;
      }
      expect((await session(id))?.reason).toBe("idle");
      expect(stoppedAt - turnAt).toBeGreaterThanOrEqual(15 * MIN);
      expect(stoppedAt - turnAt).toBeLessThan(16 * MIN);
    } finally {
      restore();
    }
  });

// ---- 止める指示（#48）

const boxes = () => ledgerKv.m.get("boxes");

test("起動を頼んだ直後に止めると、コンテナを起こさずに止まる（#48）", async () => {
  try {
    expect(await fleet.start("a")).toEqual({ ok: true });
    expect(await phase("a")).toBe("starting");
    expect(await fleet.stop("a", "user")).toBe(true);
    await settleUnit("a");
    expect([await phase("a"), (await session("a"))?.reason, unitKv("a").peek(), boxes()]).toEqual(["stopped", "user", null, undefined]);
    expect(fakes.get("a")!.calls).not.toContain("boot");
  } finally {
    restore();
  }
});

test("t3 を起こす前に止めると、残りの起動をやめ、退避を増やさずにコンテナを消す（#48）", async () => {
  try {
    await bootUnit("a");
    await fleet.stop("a", "user");
    await settleUnit("a");
    const kept = [...bucket.keys()];
    expect(kept).toHaveLength(1);
    const f = fakes.get("a")!;
    for (const [step, ...skipped] of [["boot", "restore state-a-1"], ["restore state-a-1", "applyGitHub"], ["applyGitHub"], ["applyT3Defaults"]]) {
      now += MIN;
      f.calls = [];
      expect(await fleet.start("a")).toEqual({ ok: true });
      let told: boolean | undefined;
      f.during[step] = async () => (told = await fleet.stop("a", "user"));
      await alarm("a");
      await settleUnit("a");
      expect([step, told, await phase("a"), (await session("a"))?.reason, f.up, unitKv("a").peek(), boxes()]).toEqual([step, true, "stopped", "user", false, null, undefined]);
      expect([step, f.calls.filter((c) => ["startT3", "save", ...skipped].includes(c))]).toEqual([step, []]);
      expect([...bucket.keys()]).toEqual(kept);
    }
  } finally {
    restore();
  }
});

test("t3 を起こした後に止めると、起動を終えてから、保存して止める（#48）", async () => {
  try {
    for (const step of ["startT3", "waitForT3", "environmentId"]) {
      now += MIN;
      const before = bucket.size;
      expect(await fleet.start("a")).toEqual({ ok: true });
      hostOf("a");
      const f = fakes.get("a")!;
      f.calls = [];
      let told: boolean | undefined;
      f.during[step] = async () => (told = await fleet.stop("a", "user"));
      await alarm("a");
      await settleUnit("a");
      expect([step, told, await phase("a"), (await session("a"))?.reason, f.up, unitKv("a").peek(), boxes()]).toEqual([step, true, "stopped", "user", false, null, undefined]);
      expect(f.calls.slice(-4)).toEqual(["stopT3", "save", "readSaved", "destroy"]);
      expect(bucket.size).toBe(before + 1);
    }
  } finally {
    restore();
  }
});

test("起動の途中に止めた台の起動が失敗しても、台は止まる（#48）", async () => {
  try {
    expect(await fleet.start("a")).toEqual({ ok: true });
    hostOf("a");
    const f = fakes.get("a")!;
    f.fail.add("waitForT3");
    f.during.waitForT3 = () => fleet.stop("a", "user");
    await alarm("a");
    await settleUnit("a");
    expect([await phase("a"), (await session("a"))?.reason, f.up, unitKv("a").peek(), boxes()]).toEqual(["stopped", "user", false, null, undefined]);
    expect(unitKv("a").m.has("lastError")).toBe(false);
    expect(notes.some((n) => n.event === "boot-failed" && n.container === "a")).toBe(true);
    expect(f.calls).not.toContain("save");
  } finally {
    restore();
  }
});

test("起動の途中に止めた後で alarm が切れても、戻しかけのコンテナを保存しない（#48）", async () => {
  try {
    await bootUnit("a");
    await fleet.stop("a", "user");
    await settleUnit("a");
    const kept = [...bucket.keys()];
    now += MIN;
    expect(await fleet.start("a")).toEqual({ ok: true });
    const { kv } = hostOf("a");
    const f = fakes.get("a")!;
    f.calls = [];
    const cut = new Promise<void>((resolve) => {
      f.during["restore state-a-1"] = async () => {
        expect(await fleet.stop("a", "user")).toBe(true);
        resolve();
        await new Promise(() => {});
      };
    });
    void alarm("a");
    await cut;
    hosts.set("a", { kv, host: new UnitHost(kv.storage, "container:a", (x) => new Box(ctxOf(kv), env, x, fakeContainer(x, f), ledgerApi())) });
    await settleUnit("a");
    expect([await phase("a"), (await session("a"))?.reason, f.up, unitKv("a").peek(), boxes()]).toEqual(["stopped", "user", false, null, undefined]);
    expect(f.calls).not.toContain("save");
    expect([...bucket.keys()]).toEqual(kept);
  } finally {
    restore();
  }
});

test("もう止めている途中の台を止めると true を返し、やり直しの予約は早めない（#48）", async () => {
  try {
    await bootUnit("a");
    fakes.get("a")!.fail.add("save");
    expect(await fleet.stop("a", "user")).toBe(true);
    await alarm("a");
    const at = unitKv("a").peek();
    expect(at).toBe(now + 15_000);
    expect(await fleet.stop("a", "user")).toBe(true);
    expect(unitKv("a").peek()).toBe(at);
    await settleUnit("a");
    expect([await phase("a"), (await session("a"))?.reason, boxes()]).toEqual(["stopped", "user", undefined]);
  } finally {
    restore();
  }
});

test("止まっている台と、起こしたことの無い台を止めると false を返す", async () => {
  try {
    expect(await fleet.stop("a", "user")).toBe(false);
    expect(boxes()).toBeUndefined();
    await bootUnit("a");
    await fleet.stop("a", "user");
    await settleUnit("a");
    expect(await fleet.stop("a", "user")).toBe(false);
    expect(unitKv("a").peek()).toBeNull();
  } finally {
    restore();
  }
});

test("台に届かなかった止める指示は台帳が控え、次の見回りで止める。次の起動には残さない（#48）", async () => {
  try {
    await bootUnit("a");
    unreachable.add("a");
    expect(await fleet.stop("a", "user")).toBe(true);
    expect(notes.some((n) => n.event === "unit-stop-failed" && n.container === "a")).toBe(true);
    unreachable.delete("a");
    expect(await phase("a")).toBe("running");
    await alarm("a");
    expect([await phase("a"), (await session("a"))?.reason]).toEqual(["stopping", "user"]);
    await settleUnit("a");
    expect([await phase("a"), boxes()]).toEqual(["stopped", undefined]);
    await bootUnit("a");
    await alarm("a");
    expect(await phase("a")).toBe("running");
  } finally {
    restore();
  }
});

test("start が台に届く前に止めても、台は動き続けない（#48）", async () => {
  try {
    let told: boolean | undefined;
    beforeStart = async () => (told = await fleet.stop("a", "user"));
    expect(await fleet.start("a")).toEqual({ ok: true });
    expect(told).toBe(true);
    await settleUnit("a");
    expect([await phase("a"), (await session("a"))?.reason, boxes()]).toEqual(["stopped", "user", undefined]);
    expect(fakes.get("a")!.calls).not.toContain("boot");
  } finally {
    restore();
  }
});

test("止まった知らせを受けた台帳が同じ台をすぐ起こしても、起動の予約が消えない（#48）", async () => {
  try {
    await bootUnit("a");
    const first = (await session("a"))!.id;
    let again: unknown;
    afterClosed = async () => {
      afterClosed = undefined;
      again = await fleet.start("a");
    };
    expect(await fleet.stop("a", "user")).toBe(true);
    await alarm("a");
    expect(again).toEqual({ ok: true });
    expect((await session("a"))!.id).not.toBe(first);
    expect([await phase("a"), unitKv("a").peek()]).toEqual(["starting", now]);
    await alarm("a");
    expect([await phase("a"), fakes.get("a")!.up]).toEqual(["running", true]);
  } finally {
    restore();
  }
});

test("止めている途中の台に start を送ると、ok でなく止めている途中だと返す。止まり終えれば起きる（#50）", async () => {
  try {
    max = 2;
    await bootUnit("a");
    expect(await fleet.stop("a", "user")).toBe(true);
    const first = (await session("a"))!.id;
    expect(await fleet.start("a")).toEqual({ ok: false, error: { code: "container_stopping" } });
    expect([await phase("a"), (ledgerKv.m.get("boxes") as Record<string, { session: string }>).a.session]).toEqual(["stopping", first]);
    await settleUnit("a");
    expect(await fleet.start("a")).toEqual({ ok: true });
    expect([await phase("a"), (await session("a"))!.id === first]).toEqual(["starting", false]);
  } finally {
    restore();
  }
});

test("台帳の控えに無い台が止めている途中なら、start は断られて枠を返す。止まり終えれば起きる（#50）", async () => {
  try {
    max = 2;
    await bootUnit("a");
    expect(await fleet.stop("a", "user")).toBe(true);
    ledgerKv.m.delete("boxes");
    unitKv("a").take();
    expect(await fleet.start("a")).toEqual({ ok: false, error: { code: "container_stopping" } });
    expect(ledgerKv.m.has("boxes")).toBe(false);
    expect(unitKv("a").peek()).not.toBeNull();
    await settleUnit("a");
    expect(await fleet.start("a")).toEqual({ ok: true });
    expect(await phase("a")).toBe("starting");
  } finally {
    restore();
  }
});

test("動いている台に start を送っても、起こし直さずに ok を返す（#50）", async () => {
  try {
    max = 2;
    await bootUnit("a");
    const { id } = (await session("a"))!;
    expect(await fleet.start("a")).toEqual({ ok: true });
    expect([await phase("a"), (await session("a"))!.id]).toEqual(["running", id]);
  } finally {
    restore();
  }
});

// ---- environmentId

test("別の台が控えている environmentId を知らせた台は、上書きせずに env-conflict で止める", async () => {
  try {
    max = 2;
    await fleet.environment("main", "env-x");
    expect(await fleet.start("a")).toEqual({ ok: true });
    hostOf("a");
    fakes.get("a")!.env = "env-x";
    await alarm("a");
    expect(await phase("a")).toBe("stopping");
    expect(unitKv("a").m.get("lastError")).toEqual({ code: "environment_conflict", args: { other: "main" } });
    expect(ledgerKv.m.get("environments")).toEqual({ "env-x": "main" });
    expect(notes.some((n) => n.event === "environment-conflict" && n.container === "a" && n.other === "main")).toBe(true);
    await settleUnit("a");
    expect([await phase("a"), (await session("a"))?.reason, unitKv("a").peek()]).toEqual(["stopped", "env-conflict", null]);
  } finally {
    restore();
  }
});

test("起動で environmentId を読めなかった台は、見回りで読み直して控える。読めない間も記録は1回だけで、控えた後は読まない（#44）", async () => {
  try {
    max = 2;
    expect(await fleet.start("a")).toEqual({ ok: true });
    hostOf("a");
    const f = fakes.get("a")!;
    f.fail.add("environmentId");
    await alarm("a");
    expect(await phase("a")).toBe("running");
    expect(ledgerKv.m.get("environments")).toBeUndefined();
    await alarm("a");
    expect(ledgerKv.m.get("environments")).toBeUndefined();
    f.fail.delete("environmentId");
    await alarm("a");
    expect(ledgerKv.m.get("environments")).toEqual({ "env-a": "a" });
    expect(notes.filter((n) => n.event === "environment-unread")).toHaveLength(1);
    const before = f.calls.length;
    await alarm("a");
    expect(f.calls.slice(before)).not.toContain("environmentId");
    expect(await phase("a")).toBe("running");
  } finally {
    restore();
  }
});

test("控えた environmentId は、Durable Object が入れ替わった後の見回りでも読み直さない（#44）", async () => {
  try {
    max = 2;
    await bootUnit("a");
    const { kv } = hostOf("a");
    const f = fakes.get("a")!;
    hosts.set("a", { kv, host: new UnitHost(kv.storage, "container:a", (x) => new Box(ctxOf(kv), env, x, fakeContainer(x, f), ledgerApi())) });
    const before = f.calls.length;
    await alarm("a");
    expect(await phase("a")).toBe("running");
    expect(f.calls.slice(before)).not.toContain("environmentId");
  } finally {
    restore();
  }
});

test("途中で切れた起動をやり直して environmentId を読めなかったら、前の試みで控えた値を消し、見回りで読み直す（#44）", async () => {
  try {
    max = 2;
    expect(await fleet.start("a")).toEqual({ ok: true });
    hostOf("a");
    const kv = unitKv("a");
    kv.m.set("session", { ...(kv.m.get("session") as Session), tries: 1, environment: "env-old" });
    ledgerKv.m.set("environments", { "env-old": "a" });
    const f = fakes.get("a")!;
    f.fail.add("environmentId");
    await alarm("a");
    expect(await phase("a")).toBe("running");
    expect((await session("a"))?.environment).toBeUndefined();
    f.fail.delete("environmentId");
    await alarm("a");
    expect(ledgerKv.m.get("environments")).toEqual({ "env-a": "a" });
    expect((await session("a"))?.environment).toBe("env-a");
  } finally {
    restore();
  }
});

test("見回りで読み直した environmentId が別の台のものなら、上書きせずに env-conflict で止める（#44）", async () => {
  try {
    max = 2;
    await fleet.environment("main", "env-x");
    expect(await fleet.start("a")).toEqual({ ok: true });
    hostOf("a");
    const f = fakes.get("a")!;
    f.fail.add("environmentId");
    await alarm("a");
    expect(await phase("a")).toBe("running");
    f.fail.delete("environmentId");
    f.env = "env-x";
    await alarm("a");
    expect(await phase("a")).toBe("stopping");
    expect(unitKv("a").m.get("lastError")).toEqual({ code: "environment_conflict", args: { other: "main" } });
    await settleUnit("a");
    expect([await phase("a"), (await session("a"))?.reason, unitKv("a").peek()]).toEqual(["stopped", "env-conflict", null]);
    expect(ledgerKv.m.get("environments")).toEqual({ "env-x": "main" });
  } finally {
    restore();
  }
});

test("同じ台が前と違う environmentId を知らせたら、古い対応を消して控える。止めても対応は残す", () => {
  expect(recordEnvironment({ e1: "a", e2: "b" }, "a", "e3")).toEqual({ next: { e2: "b", e3: "a" }, conflict: null });
  expect(recordEnvironment({ e1: "a" }, "b", "e1")).toEqual({ next: { e1: "a" }, conflict: "a" });
  expect(recordEnvironment({ e1: "a" }, "a", "e1")).toEqual({ next: { e1: "a" }, conflict: null });
});

// ---- 落ちたとき

test("台帳に届かない見回りが3回続くと、台は保存して止まる。届かなかった時間は、台帳が確かめたときに1回だけ足す", async () => {
  try {
    max = 2;
    await bootUnit("a");
    const started = now;
    ledgerDown = true;
    for (let i = 0; i < 3; i++) await alarm("a");
    expect([await phase("a"), (await session("a"))?.reason]).toEqual(["stopping", "lost"]);
    await settleUnit("a");
    expect(await phase("a")).toBe("stopped");
    expect(fakes.get("a")!.calls.slice(-3)).toEqual(["save", "readSaved", "destroy"]);
    const ran = now - started;
    expect(unitKv("a").m.get("unsettled")).toEqual({ session: (await session("a"))!.id, ranMs: ran });
    expect(unitKv("a").peek()).toBeNull();
    ledgerDown = false;
    now += 4 * MIN;
    await fleet.check(await fleet.units(), now);
    expect(ledgerKv.m.has("boxes")).toBe(false);
    expect(ledgerKv.m.get("usage")).toEqual({ month: "2026-12", ms: ran });
    await fleet.check(await fleet.units(), now + 10 * MIN);
    expect(ledgerKv.m.get("usage")).toEqual({ month: "2026-12", ms: ran });
  } finally {
    restore();
  }
});

test("台の alarm が無くなったら、台帳が3分を過ぎて気づき、台に予約し直させる。コンテナは消さない", async () => {
  try {
    max = 2;
    await bootUnit("a");
    unitKv("a").take();
    await fleet.check(await fleet.units(), now + 2 * MIN);
    expect(unitKv("a").peek()).toBeNull();
    now += 4 * MIN;
    await fleet.check(await fleet.units(), now);
    expect(unitKv("a").peek()).toBe(now);
    expect(fakes.get("a")!.calls).not.toContain("destroy");
    expect(Object.keys(ledgerKv.m.get("boxes") as object)).toEqual(["a"]);
  } finally {
    restore();
  }
});

test("枠を取った後に台へ start が届かなければ、枠を残し、台帳が確かめて外す", async () => {
  try {
    max = 2;
    unreachable.add("a");
    expect(await fleet.start("a")).toEqual({ ok: false, error: { code: "container_unreachable" } });
    expect(Object.keys(ledgerKv.m.get("boxes") as object)).toEqual(["a"]);
    unreachable.delete("a");
    now += 4 * MIN;
    await fleet.check(await fleet.units(), now);
    expect(ledgerKv.m.has("boxes")).toBe(false);
    expect(ledgerKv.m.get("usage")).toEqual({ month: "2026-12", ms: 0 });
  } finally {
    restore();
  }
});

test("台が start をはっきり断ったら、何も動いていないので枠をすぐ外す", async () => {
  try {
    max = 2;
    refused.add("a");
    expect(await fleet.start("a")).toEqual({ ok: false, error: { code: "disabled" } });
    expect(ledgerKv.m.has("boxes")).toBe(false);
  } finally {
    restore();
  }
});

test("台帳が知らない起動の台は、次の見回りで止める", async () => {
  try {
    max = 2;
    await bootUnit("a");
    ledgerKv.m.delete("boxes");
    await alarm("a");
    expect([await phase("a"), (await session("a"))?.reason]).toEqual(["stopping", "lost"]);
  } finally {
    restore();
  }
});

test("確かめた答えから控えをどうするか", () => {
  const u = { session: "s", startedAt: 0, seenAt: 5 * MIN };
  expect(afterCheck(u, { phase: "none", session: null, unsettled: null })).toEqual({ settle: 0 });
  expect(afterCheck(u, { phase: "stopped", session: "s", unsettled: { session: "s", ranMs: 7 } })).toEqual({ settle: 7 });
  expect(afterCheck(u, { phase: "stopped", session: "s", unsettled: null })).toEqual({ settle: 6 * MIN });
  expect(afterCheck(u, { phase: "running", session: "s", unsettled: null })).toBeNull();
  expect(afterCheck(u, { phase: "running", session: "old", unsettled: null })).toBeNull();
  expect(afterCheck(u, { phase: "stopped", session: "old", unsettled: null })).toEqual({ settle: 0 });
  expect(settle({ units: { a: u }, usage: undefined, id: "a", session: "other", ranMs: 1, now: 10 * MIN })).toBeNull();
  expect(settle({ units: { a: u }, usage: undefined, id: "a", session: "s", ranMs: H, now: 10 * MIN })?.usage.ms).toBe(10 * MIN);
  expect(staleUnits({ a: u, b: { ...u, checkedAt: 8 * MIN }, c: { ...u, seenAt: 9 * MIN } }, 10 * MIN)).toEqual(["a"]);
});

// ---- 変えた値を全部の台へ置く

test("変えた値は、動いている台にだけ置く。GitHub を置けなければ、その台を止める", async () => {
  try {
    max = 3;
    await bootUnit("a");
    await bootUnit("b");
    expect(await fleet.start("c")).toEqual({ ok: true });
    for (const id of ["a", "b", "c"]) fakes.get(id)!.calls = [];
    fakes.get("b")!.fail.add("applyGitHub");
    await fleet.push(async () => ({ what: "github", github: { default: null, tokens: [] } }));
    expect(fakes.get("a")!.calls).toEqual(["applyGitHub"]);
    expect(fakes.get("c")!.calls).toEqual([]);
    expect([await phase("b"), (await session("b"))?.reason]).toEqual(["stopping", "key-changed"]);
    expect(notes.filter((n) => n.event === "unit-apply-failed").map((n) => [n.container, n.stopped])).toEqual([["b", true]]);
    fakes.get("a")!.fail.add("applyMcp");
    await fleet.push(async () => ({ what: "mcp", names: [] }));
    expect(await phase("a")).toBe("running");
  } finally {
    restore();
  }
});

// ---- 履歴（#42）

const entrance = (): HistorySession => ({ threadId: "m1", title: "入口の会話", repo: null, branch: null, worktreePath: null, threadPath: "/env-main/m1", status: "completed", createdAt: now, updatedAt: now, pr: null, runId: null, issue: null, source: "ui", error: null });
const t3Calls = (id: string) => fakes.get(id)!.calls.filter((c) => c.startsWith("t3_") || c === "issueMcpToken");

test("台は見回りのたびに自分の t3 の一覧を台帳へ送り、台帳はその台の会話として控える。main の会話は消えた扱いにしない", async () => {
  try {
    max = 2;
    const main = entrance();
    history.set("m1", main);
    await bootUnit("b");
    const b = fakes.get("b")!;
    b.threads = [{ threadId: "b1", projectId: "p", title: "repo の会話", updatedAt: new Date(now).toISOString(), link: "https://x.example.com/env-b/b1" }];
    b.details = { b1: { threadId: "b1", branch: "fix/b", worktreePath: "/home/node/.t3/worktrees/b/fix-b" } };
    await alarm("b");
    expect(history.get("m1")).toEqual(main);
    expect(history.get("b1")).toMatchObject({ container: "b", repo: "octo/b", branch: "fix/b", threadPath: "/env-b/b1" });
    expect(t3Calls("b")).toEqual(["issueMcpToken", "t3_thread_list", "t3_project_list", "t3_thread_read b1"]);
    expect(String(unitKv("b").m.get("mcpToken"))).not.toContain("mcp-b");
    expect(ledgerKv.m.has("mcpToken")).toBe(false);

    b.calls = [];
    await alarm("b");
    expect(t3Calls("b")).toEqual(["t3_thread_list", "t3_project_list"]);

    b.threads = [];
    await alarm("b");
    expect(history.get("b1")?.gone).toBe(true);
    expect(history.get("m1")).toEqual(main);
  } finally {
    restore();
  }
});

test("台は一覧を読めなければ台帳へ何も送らず、動き続ける", async () => {
  try {
    const main = entrance();
    history.set("m1", main);
    await bootUnit("b");
    fakes.get("b")!.fail.add("t3_thread_list");
    await alarm("b");
    expect(await phase("b")).toBe("running");
    expect([...history.values()]).toEqual([main]);
    expect(notes.map((n) => n.event)).toContain("history-sync-failed");
  } finally {
    restore();
  }
});

test("止める直前にも一覧を送る", async () => {
  try {
    await bootUnit("b");
    fakes.get("b")!.threads = [{ threadId: "b1", projectId: "p", updatedAt: new Date(now).toISOString() }];
    expect(await fleet.stop("b", "user")).toBe(true);
    await settleUnit("b");
    expect(await phase("b")).toBe("stopped");
    expect(history.get("b1")).toMatchObject({ container: "b" });
  } finally {
    restore();
  }
});

test("台の t3 が古いトークンを断ったら、発行し直して同じ見回りで読み直す", async () => {
  try {
    await bootUnit("b");
    unitKv("b").m.set("mcpToken", await seal("stale", SECRET, "t3-mcp"));
    fakes.get("b")!.threads = [{ threadId: "b1", projectId: "p", updatedAt: new Date(now).toISOString() }];
    await alarm("b");
    expect(t3Calls("b")).toEqual(["t3_thread_list", "issueMcpToken", "t3_thread_list", "t3_project_list", "t3_thread_read b1"]);
    expect(history.get("b1")).toMatchObject({ container: "b" });
  } finally {
    restore();
  }
});

// ---- No project の会話から始める repo の会話の台（#63）

test("台は、台帳から知らされたときだけ、起こす会話を台帳に聞く。run の台の見回りには呼び出しを足さない", async () => {
  try {
    max = 2;
    await bootUnit("a");
    await alarm("a");
    await alarm("a");
    expect(linkAsks).toEqual([]);
    await unitApi("a").unitLinkReady();
    expect(unitKv("a").peek()).toBe(now);
    await alarm("a");
    expect(linkAsks).toEqual(["a"]);
    await alarm("a");
    expect(linkAsks).toEqual(["a"]);
  } finally {
    restore();
  }
});

test("起きる前に知らされた台は、起動を終えたらすぐの alarm で聞く。1分待たない", async () => {
  try {
    max = 2;
    expect(await fleet.start("a")).toEqual({ ok: true });
    await unitApi("a").unitLinkReady();
    await alarm("a");
    expect(await phase("a")).toBe("running");
    expect(linkAsks).toEqual([]);
    expect(unitKv("a").peek()).toBe(now);
    await alarm("a");
    expect(linkAsks).toEqual(["a"]);
  } finally {
    restore();
  }
});

test("main の Codex と Antigravity の有効の値は、人が開いた台にだけ渡す。run の台と、値の無い導入には渡さない", async () => {
  try {
    max = 4;
    await bootUnit("a");
    expect(fakes.get("a")!.providers).toBeUndefined();
    ledgerKv.m.set("t3Providers", { codex: true, antigravity: false });
    await bootUnit("b");
    expect(fakes.get("b")!.providers).toEqual({ codex: true, antigravity: false });
    expect(await fleet.start("c", true)).toEqual({ ok: true });
    await alarm("c");
    expect(fakes.get("c")!.providers).toBeUndefined();
    ledgerKv.m.set("t3Providers", { codex: "yes" });
    await bootUnit("d");
    expect(fakes.get("d")!.providers).toBeUndefined();
  } finally {
    restore();
  }
});
