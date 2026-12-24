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
let entrance: unknown;
let saved: string;
let active: number;
let latest: unknown;
let holding: boolean;
let links: unknown[];
let runsFailed: unknown[];
let notes: unknown[][];
let moved: { thread: string; at: string }[] | undefined;
let during: Record<string, () => Promise<unknown>>;
const hook = async (name: string) => {
  const f = during[name];
  delete during[name];
  await f?.();
};
const container = {
  running: async () => (calls.push("running"), await hook("running"), up),
  destroy: async () => (calls.push("destroy"), await hook("destroy"), void (up = false)),
  boot: async () => ((up = true), calls.push("boot"), await hook("boot")),
  trustEgressCa: async () => void calls.push("trustEgressCa"),
  restore: async (body: ReadableStream) => (calls.push(`restore ${await new Response(body).text()}`), { size: 7, sendMs: 3, checkMs: 1, unpackMs: 2 }),
  startT3: async (_auth: unknown, e?: unknown) => void (calls.push("startT3"), (entrance = e)),
  waitForT3: async () => (calls.push("waitForT3"), await hook("waitForT3")),
  issueBearer: async () => (calls.push("issueBearer"), "bearer-1"),
  bearerWorks: async () => (calls.push("bearerWorks"), true),
  turns: async (_env?: boolean, since?: string) => (calls.push("turns"), await hook("turns"), { active, waiting: 0, completed: 0, failed: 0, latestTurnAt: latest, ...(since === undefined ? {} : { moved }) }),
  environmentId: async () => "env-1",
  t3Version: async () => "0.1.16",
  threadCopy: async (_bearer: string, thread: string) => (calls.push(`threadCopy ${thread}`), await hook("threadCopy"), { view: {}, title: thread, items: {}, dropped: [] }),
  stopT3: async () => void calls.push("stopT3"),
  save: async () => (calls.push("save"), await hook("save"), { path: "/tmp/agent-cloud/save.bin", size: saved.length, ms: 1, live: false }),
  readSaved: async () => (calls.push("readSaved"), new Blob([saved]).stream()),
  saveClaudeConfig: async () => (calls.push("saveClaudeConfig"), { changed: false, fingerprint: "f" }),
} as unknown as LifecycleArgs[2];

const ledger = new Proxy({} as LifecycleArgs[3], {
  get: (_t, name: string) => async (arg: unknown, data?: unknown) => {
    calls.push(`ledger.${name}`);
    if (name === "note") notes.push([arg, data]);
    if (name === "failActiveRuns") runsFailed.push(arg);
    await hook(`ledger.${name}`);
    if (name === "limits") return readLimits({});
    if (name === "activeLinks") return links;
    if (name === "runTick") return holding;
    if (name === "linkTick" || name === "canStartRun") return false;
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
  active = 0;
  latest = undefined;
  holding = false;
  links = [];
  runsFailed = [];
  notes = [];
  moved = undefined;
  during = {};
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
    expect(calls.filter((c) => !c.startsWith("ledger."))).toEqual(["running", "stopT3", "save", "readSaved", "saveClaudeConfig", "destroy"]);
    expect([...bucket.keys()]).toEqual(["workspaces/main/2026-12-01T00:01:00.000Z.bin"]);
    expect((await life.session())?.phase).toBe("stopped");
    expect(kv.m.get("usage")).toEqual({ month: "2026-12", ms: 60_000 });
    expect([...kv.m.keys()].sort()).toEqual(["backups", "bearer", "session", "usage"]);
  } finally {
    Date.now = realNow;
  }
});

test("main は t3 を入口として起こす（#71）", async () => {
  try {
    entrance = "unset";
    await life.start();
    await alarm();
    expect(entrance).toBe(true);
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

test("起動の記録に、戻した退避を送る時間と展開する時間を分けて残す。戻す退避が無い起動には残さない（#3）", async () => {
  const started = () => notes.filter(([event]) => event === "started").map(([, data]) => data as { marks: Record<string, number>; restore?: unknown });
  try {
    await life.start();
    await alarm();
    await life.stop();
    await alarm();
    kv.takeAlarm();
    await life.start();
    await alarm();
    expect(started().map((s) => s.restore)).toEqual([undefined, { size: 7, sendMs: 3, checkMs: 1, unpackMs: 2 }]);
    expect(Object.keys(started()[1]!.marks)).toEqual(["container", "restored", "t3", "ready"]);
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

// ---- 止める指示（#48）

const IDLE = 15 * 60_000;

test("起動の途中の main を止めると受け付け、すぐ stopping になる。待っていた run は止めた理由で終わる（#48）", async () => {
  try {
    await life.start(true);
    during.waitForT3 = async () => {
      expect(await life.stop()).toEqual({ ok: true });
      expect((await life.session())?.phase).toBe("stopping");
    };
    await alarm();
    expect((await life.session())?.phase).toBe("stopping");
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.reason, up]).toEqual(["stopped", "user", false]);
    expect(runsFailed).toEqual(["user"]);
    await alarm();
    expect(kv.takeAlarm()).toBeNull();
  } finally {
    Date.now = realNow;
  }
});

test("t3 を起こす前の main を止めると、保存せずに消し、起動の失敗とは扱わない（#48）", async () => {
  try {
    await life.start(true);
    during.boot = async () => expect(await life.stop()).toEqual({ ok: true });
    await alarm();
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.reason, up]).toEqual(["stopped", "user", false]);
    expect(runsFailed).toEqual(["user"]);
    expect(kv.m.has("lastError")).toBe(false);
    expect(calls.filter((c) => c === "startT3" || c === "save")).toEqual([]);
  } finally {
    Date.now = realNow;
  }
});

test("起動に失敗して消している途中に人が止めても、戻しかけのコンテナを保存しない", async () => {
  try {
    await life.start();
    during.waitForT3 = async () => {
      throw new Error("t3 did not start");
    };
    during.destroy = async () => {
      throw new Error("destroy failed");
    };
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.reason]).toEqual(["stopping", "boot-failed"]);
    expect(await life.stop()).toEqual({ ok: true });
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.reason, up]).toEqual(["stopped", "boot-failed", false]);
    expect(calls).not.toContain("save");
  } finally {
    Date.now = realNow;
  }
});

test("止めた後の片付けの間に main を起こし直しても、起動を2分待たせない（#48）", async () => {
  try {
    await life.start();
    await alarm();
    await life.stop();
    during["ledger.failActiveRuns"] = async () => expect(await life.start()).toEqual({ ok: true });
    await alarm();
    expect((await life.session())?.phase).toBe("starting");
    const before = now;
    await alarm();
    expect([(await life.session())?.phase, now]).toEqual(["running", before]);
  } finally {
    Date.now = realNow;
  }
});

test("止まっている main を止めると、動いていないと返す", async () => {
  try {
    expect(await life.stop()).toEqual({ ok: false, error: { code: "not_running" } });
    expect(kv.takeAlarm()).toBeNull();
  } finally {
    Date.now = realNow;
  }
});

/** ターンの無いまま時間が過ぎ、見回りが止めると決めたところまで進める */
async function goIdle() {
  await life.start();
  await alarm();
  now += IDLE;
  await alarm();
  expect([(await life.session())?.phase, (await life.session())?.reason]).toEqual(["stopping", "idle"]);
}

test("放っておかれて止めるときに、ターンが始まっていれば止めるのをやめる", async () => {
  try {
    await goIdle();
    active = 1;
    await alarm();
    expect((await life.session())?.phase).toBe("running");
  } finally {
    Date.now = realNow;
  }
});

test("放っておかれて止まる途中に人が止めたら、ターンが始まっていても止める（#48）", async () => {
  try {
    for (const when of ["before", "during"]) {
      kv.m.clear();
      up = false;
      active = 0;
      await goIdle();
      active = 1;
      const stop = async () => expect(await life.stop()).toEqual({ ok: true });
      if (when === "before") await stop();
      else during.turns = stop;
      await alarm();
      expect([when, (await life.session())?.phase, (await life.session())?.reason, up]).toEqual([when, "stopped", "user", false]);
    }
  } finally {
    Date.now = realNow;
  }
});

test("見回りの途中に人が止めたら、その見回りが放っておかれたと決めても、理由を替えない（#48）", async () => {
  try {
    await life.start();
    await alarm();
    now += IDLE;
    during.turns = async () => expect(await life.stop()).toEqual({ ok: true });
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.reason]).toEqual(["stopping", "user"]);
    active = 1;
    await alarm();
    expect((await life.session())?.phase).toBe("stopped");
  } finally {
    Date.now = realNow;
  }
});

test("見回りの途中に人が止め、その見回りが失敗しても、止めるのを遅らせない（#48）", async () => {
  try {
    await life.start();
    await alarm();
    now += 60_000;
    during.running = async () => {
      await life.stop();
      throw new Error("sandbox was replaced");
    };
    await alarm();
    expect((await life.session())?.phase).toBe("stopping");
    const before = now;
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.reason, now]).toEqual(["stopped", "user", before]);
    expect([...bucket.keys()]).toHaveLength(1);
  } finally {
    Date.now = realNow;
  }
});

// ---- 見回りの間に始まって終わったターン（#72）

const MIN = 60_000;
/** 1分ごとの見回りを、止めると決めるまで進め、決めた見回りの時刻を返す */
async function untilStopping() {
  for (let i = 0; i < 60; i++) {
    await alarm();
    if ((await life.session())?.phase === "stopping") return now;
  }
  throw new Error("did not stop");
}

test("見回りの間に始まって終わったターンから、IDLE_MINUTES までは止めない（#72）", async () => {
  try {
    await life.start();
    await alarm();
    for (let i = 0; i < 5; i++) await alarm();
    latest = now + 30_000;
    const stoppedAt = await untilStopping();
    expect((await life.session())?.reason).toBe("idle");
    expect(stoppedAt - (latest as number)).toBeGreaterThanOrEqual(IDLE);
    expect(stoppedAt - (latest as number)).toBeLessThan(IDLE + MIN);
  } finally {
    Date.now = realNow;
  }
});

test("戻した退避の古いターン、先の時刻、時刻でない値では、止める時刻を延ばさない（#72）", async () => {
  try {
    for (const value of [-60 * MIN, 365 * 24 * 60 * MIN, Number.NaN, Number.POSITIVE_INFINITY, null, "2099-01-01T00:00:00.000Z"]) {
      kv.m.clear();
      up = false;
      await life.start();
      await alarm();
      const booted = now;
      latest = typeof value === "number" && Number.isFinite(value) ? booted + value : value;
      expect([String(value), (await untilStopping()) - booted]).toEqual([String(value), IDLE]);
    }
  } finally {
    Date.now = realNow;
  }
});

test("放っておかれて止めると決めた後に、短いターンが終わっていれば止めるのをやめる（#72）", async () => {
  try {
    await goIdle();
    now += 5_000;
    const turnAt = now - 1_000;
    latest = turnAt;
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.lastTurnAt]).toEqual(["running", turnAt]);
    expect(up).toBe(true);
  } finally {
    Date.now = realNow;
  }
});

test("run だけの台は、今までどおり run を最後に見た見回りから3分で止める（#72）", async () => {
  try {
    await life.start(true);
    await alarm();
    holding = true;
    await alarm();
    latest = now + 20_000;
    await alarm();
    const lastHeld = now;
    holding = false;
    expect((await untilStopping()) - lastHeld).toBe(3 * MIN);
  } finally {
    Date.now = realNow;
  }
});

test("run だけの台は、見回りの間に run を中止しても、run を最後に見た見回りから3分で止める（#72）", async () => {
  try {
    await life.start(true);
    await alarm();
    holding = true;
    await alarm();
    const lastHeld = now;
    holding = false;
    latest = now + 20_000;
    expect((await untilStopping()) - lastHeld).toBe(3 * MIN);
  } finally {
    Date.now = realNow;
  }
});

// ---- 見回りの間に終わった短いターンの後の、動かしたままの保存（#75）

const { CHECKPOINT_MS } = await import("../lib/checkpoint");
const saves = () => calls.filter((c) => c === "save").length;

/** 起こして、ターンの無い見回りを2回進める */
async function settled() {
  await life.start();
  await alarm();
  await alarm();
  await alarm();
  calls = [];
}

test("見回りの間に始まって終わったターンの後、次の見回りで動かしたまま保存する。同じターンでは1回だけ（#75）", async () => {
  try {
    await settled();
    latest = now + 30_000;
    await alarm();
    expect([saves(), (await life.session())?.savedAt]).toEqual([1, now]);
    for (let i = 0; i < 5; i++) await alarm();
    expect(saves()).toBe(1);
  } finally {
    Date.now = realNow;
  }
});

test("見回りで動いているのを見たターンは、今までどおり終わった直後に1回だけ保存する（#75）", async () => {
  try {
    await settled();
    active = 1;
    await alarm();
    active = 0;
    latest = now + 30_000;
    await alarm();
    expect(saves()).toBe(1);
    for (let i = 0; i < 3; i++) await alarm();
    expect(saves()).toBe(1);
  } finally {
    Date.now = realNow;
  }
});

test("戻した退避の古いターン、先の時刻、時刻でない値、latestTurnAt を返さない前の版のイメージでは、ターンの外で保存しない（#75）", async () => {
  try {
    for (const value of [undefined, -60 * MIN, 365 * 24 * 60 * MIN, Number.NaN, Number.POSITIVE_INFINITY, null, "2099-01-01T00:00:00.000Z"]) {
      kv.m.clear();
      up = false;
      latest = undefined;
      await life.start();
      await alarm();
      const booted = now;
      latest = typeof value === "number" && Number.isFinite(value) ? booted + value : value;
      calls = [];
      for (let i = 0; i < 5; i++) await alarm();
      expect([String(value), saves()]).toEqual([String(value), 0]);
    }
  } finally {
    Date.now = realNow;
  }
});

test("ターンが動いている間は、記録の時刻が新しくても、前の保存から CHECKPOINT_MS までは保存しない（#75）", async () => {
  try {
    await life.start();
    await alarm();
    const booted = now;
    active = 1;
    latest = booted + 30_000;
    calls = [];
    for (let i = 0; i < 20 && saves() === 0; i++) await alarm();
    expect([saves(), now - booted]).toEqual([1, CHECKPOINT_MS]);
  } finally {
    Date.now = realNow;
  }
});

test("会話を始めている途中のつなぎがあっても、終わったターンを次の見回りで1回だけ保存する（#97）", async () => {
  try {
    await settled();
    links = [{ state: "starting", step: "launch" }];
    latest = now + 30_000;
    await alarm();
    await alarm();
    expect(saves()).toBe(1);
  } finally {
    Date.now = realNow;
  }
});

test("短いターンの後の保存が失敗しても、次の見回りで繰り返さない（#75）", async () => {
  try {
    await settled();
    latest = now + 30_000;
    during.save = async () => {
      throw new Error("tar failed");
    };
    await alarm();
    expect([saves(), (await life.session())?.phase]).toEqual([1, "running"]);
    for (let i = 0; i < 3; i++) await alarm();
    expect(saves()).toBe(1);
  } finally {
    Date.now = realNow;
  }
});

test("放っておかれて止めるのを短いターンでやめた台は、次の見回りで保存する（#75）", async () => {
  try {
    await goIdle();
    now += 5_000;
    latest = now - 1_000;
    await alarm();
    expect((await life.session())?.phase).toBe("running");
    calls = [];
    await alarm();
    expect(saves()).toBe(1);
  } finally {
    Date.now = realNow;
  }
});

test("run が動いて止める時刻が毎分延びても、ターンが無ければ保存しない（#75）", async () => {
  try {
    await settled();
    holding = true;
    for (let i = 0; i < 5; i++) await alarm();
    expect([saves(), (await life.session())?.lastTurnAt]).toEqual([0, now]);
  } finally {
    Date.now = realNow;
  }
});

test("run だけの台は、今までどおり記録の時刻では保存しない（#75）", async () => {
  try {
    await life.start(true);
    await alarm();
    holding = true;
    await alarm();
    calls = [];
    latest = now + 30_000;
    for (let i = 0; i < 3; i++) await alarm();
    expect([saves(), (await life.session())?.phase]).toEqual([0, "running"]);
  } finally {
    Date.now = realNow;
  }
});

// ---- 会話の中身の写し（#94）

const written: string[] = [];
/** environmentId を控える台。conflict なら、別の台が同じ id を名乗っている */
function withUnit(conflict = false) {
  const bindings = { ...env, STORAGE: { put: async (k: string) => void written.push(k) } as unknown as R2Bucket };
  return new Lifecycle({ storage: kv.storage, waitUntil: () => {} } as unknown as DurableObjectState, bindings, container, ledger, {
    id: "main", read: async (k) => kv.storage.get(k) as never, used: async () => 0, beat: async () => null, ready: async () => (conflict ? "env-conflict" : null), closed: async () => {}, strayCheck: true,
  });
}
const reads = () => calls.filter((c) => c.startsWith("threadCopy"));
const at = (t: number) => new Date(t).toISOString();

test("見回りで動いた会話だけを写し、動かなければ書かない。見回りの turns は1回のまま（#94）", async () => {
  try {
    life = withUnit();
    written.length = 0;
    await life.start();
    await alarm();
    moved = [{ thread: "a", at: at(now) }];
    calls = [];
    await alarm();
    expect([reads(), written.length, calls.filter((c) => c === "turns").length]).toEqual([["threadCopy a"], 1, 1]);
    for (let i = 0; i < 3; i++) await alarm();
    expect([reads().length, written.length]).toEqual([1, 1]);
  } finally {
    Date.now = realNow;
  }
});

test("止める直前に動いた会話も、t3 を止める前に写す（#94）", async () => {
  try {
    life = withUnit();
    await life.start();
    await alarm();
    now += 5_000;
    moved = [{ thread: "late", at: at(now) }];
    calls = [];
    await life.stop();
    await alarm();
    expect(calls.filter((c) => /^(threadCopy|stopT3|save$|destroy)/.test(c))).toEqual(["threadCopy late", "stopT3", "save", "destroy"]);
  } finally {
    Date.now = realNow;
  }
});

test("写しに失敗しても、見回り、保存、停止を止めない（#94）", async () => {
  try {
    life = withUnit();
    await life.start();
    await alarm();
    moved = [{ thread: "a", at: at(now) }];
    const fail = async () => {
      throw new Error("t3 returned 500");
    };
    during.threadCopy = fail;
    await alarm();
    expect([(await life.session())?.phase, (await life.session())?.tries]).toEqual(["running", 0]);
    during.threadCopy = fail;
    await life.stop();
    during.turns = fail;
    calls = [];
    await alarm();
    expect([(await life.session())?.phase, saves(), kv.m.has("lastError")]).toEqual(["stopped", 1, false]);
  } finally {
    Date.now = realNow;
  }
});

test("environmentId が別の台と重なって止まる台は、写さない（#94）", async () => {
  try {
    life = withUnit(true);
    written.length = 0;
    moved = [{ thread: "a", at: at(now) }];
    await life.start();
    await alarm();
    await alarm();
    expect([(await life.session())?.reason, reads(), written]).toEqual(["env-conflict", [], []]);
  } finally {
    Date.now = realNow;
  }
});

test("起動の途中に人が止めても、environmentId が重なる台は写さない（#94）", async () => {
  try {
    life = withUnit(true);
    moved = [{ thread: "a", at: at(now) }];
    await life.start();
    during.waitForT3 = async () => void (await life.stop());
    await alarm();
    await alarm();
    expect([(await life.session())?.reason, reads()]).toEqual(["user", []]);
  } finally {
    Date.now = realNow;
  }
});
