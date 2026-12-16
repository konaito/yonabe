// コンテナ main の起動、見回り、停止、退避。保存のキーの名前と R2 の名前は、前の版に戻しても main が起きるよう変えない（#32）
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
type LifecycleArgs = ConstructorParameters<typeof Lifecycle>;
const { readLimits } = await import("../lib/limits");

function fakeStorage() {
  const m = new Map<string, unknown>();
  let alarm: number | null = null;
  const touched = new Set<string>();
  const storage = {
    get: async (k: string) => (touched.add(k), structuredClone(m.get(k))),
    put: async (k: string, v: unknown) => void (touched.add(k), m.set(k, structuredClone(v))),
    delete: async (k: string) => (touched.add(k), m.delete(k)),
    setAlarm: async (t: number) => void (alarm = t),
    getAlarm: async () => alarm,
  };
  return { m, touched, storage, takeAlarm: () => [alarm, (alarm = null)][0] };
}

let calls: string[];
let up: boolean;
let saved: string;
const container = {
  running: async () => (calls.push("running"), up),
  destroy: async () => void (calls.push("destroy"), (up = false)),
  boot: async () => void (calls.push("boot"), (up = true)),
  trustEgressCa: async () => void calls.push("trustEgressCa"),
  restore: async (body: ReadableStream) => void calls.push(`restore ${await new Response(body).text()}`),
  startT3: async () => void calls.push("startT3"),
  waitForT3: async () => void calls.push("waitForT3"),
  issueBearer: async () => (calls.push("issueBearer"), "bearer-1"),
  bearerWorks: async () => (calls.push("bearerWorks"), true),
  turns: async () => (calls.push("turns"), { active: 0, waiting: 0, completed: 0, failed: 0 }),
  stopT3: async () => void calls.push("stopT3"),
  save: async () => (calls.push("save"), { path: "/tmp/agent-cloud/save.bin", size: saved.length, ms: 1, live: false }),
  readSaved: async () => (calls.push("readSaved"), new Blob([saved]).stream()),
} as unknown as LifecycleArgs[2];

const ledger = new Proxy({} as LifecycleArgs[3], {
  get: (_t, name: string) => async () => {
    calls.push(`ledger.${name}`);
    if (name === "limits") return readLimits({});
    if (name === "activeLinks") return [];
    if (name === "linkTick" || name === "runTick" || name === "runRepoJob" || name === "canStartRun") return false;
  },
});

const env = { AGENT_CLOUD_SECRET: btoa("k".repeat(32)), STORAGE: {} as R2Bucket };
let kv: ReturnType<typeof fakeStorage>;
let life: InstanceType<typeof Lifecycle>;
let now: number;
const realNow = Date.now;

beforeEach(() => {
  bucket.clear();
  kv = fakeStorage();
  calls = [];
  up = false;
  saved = "state-1";
  now = Date.UTC(2026, 11, 1);
  Date.now = () => now;
  life = new Lifecycle({ storage: kv.storage, waitUntil: () => {} } as unknown as DurableObjectState, env, container, ledger);
});
const alarm = async () => {
  const at = kv.takeAlarm();
  if (at === null) throw new Error("no alarm");
  if (at > now) now = at;
  await life.alarm();
};

test("main は、起こして止めると session、bearer、backups、usage に書き、退避を workspaces/main/ に置く", async () => {
  try {
    expect(await life.start()).toEqual({ ok: true });
    await alarm();
    expect((await life.session())?.phase).toBe("running");
    calls = [];
    now += 60_000;
    expect(await life.stop()).toEqual({ ok: true });
    await alarm();
    expect(calls.filter((c) => !c.startsWith("ledger."))).toEqual(["running", "stopT3", "save", "readSaved", "destroy"]);
    expect([...bucket.keys()]).toEqual(["workspaces/main/2026-12-01T00:01:00.000Z.bin"]);
    expect((await life.session())?.phase).toBe("stopped");
    expect(kv.m.get("usage")).toEqual({ month: "2026-12", ms: 60_000 });
    expect([...kv.m.keys()].sort()).toEqual(["backups", "bearer", "session", "usage"]);
  } finally {
    Date.now = realNow;
  }
});

test("起こし直すと、main の一番新しい退避を戻す", async () => {
  try {
    await life.start();
    await alarm();
    await life.stop();
    await alarm();
    kv.takeAlarm();
    calls = [];
    now += 60_000;
    await life.start();
    await alarm();
    expect(calls.filter((c) => !c.startsWith("ledger."))).toEqual(["running", "boot", "trustEgressCa", "restore state-1", "startT3", "waitForT3", "bearerWorks"]);
    expect((await life.session())?.phase).toBe("running");
  } finally {
    Date.now = realNow;
  }
});

test("main の起動と停止が台帳に頼むことの順は変えない", async () => {
  try {
    await life.start();
    await alarm();
    const boot = calls.filter((c) => c.startsWith("ledger."));
    expect(boot).toEqual([
      "ledger.limits",
      "ledger.rewriteRunFiles",
      "ledger.applyGitHub",
      "ledger.applyMcp",
      "ledger.writeAllEnv",
      "ledger.applyT3Defaults",
      "ledger.dropLostTargets",
      "ledger.note",
      "ledger.writeLinks",
      "ledger.writeClues",
      "ledger.canStartRun",
      "ledger.activeLinks",
    ]);
    calls = [];
    await life.stop();
    await alarm();
    expect(calls.filter((c) => c.startsWith("ledger."))).toEqual(["ledger.syncSessions", "ledger.note", "ledger.failActiveRuns", "ledger.activeLinks", "ledger.note"]);
  } finally {
    Date.now = realNow;
  }
});

test("今月の時間を使い切っていれば、起こさない", async () => {
  try {
    await kv.storage.put("usage", { month: "2026-12", ms: 40 * 3_600_000 });
    expect(await life.start()).toEqual({ ok: false, error: { code: "month_limit", args: { hours: 40 } } });
    expect(await life.session()).toBeUndefined();
    expect(kv.takeAlarm()).toBeNull();
  } finally {
    Date.now = realNow;
  }
});
