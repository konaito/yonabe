import { expect, test } from "bun:test";
import { checkOverrides, effectiveLimits, hourlyCost, LIMIT_KEYS, LIMIT_RANGE, monthlyCost, monthOf, readLimits, stopReason, turnSeenAt, usedMs } from "../lib/limits";
import { codeOf } from "../lib/messages";
import { containerLimit, runContainerLimit } from "../lib/limits";
import { nextStep, pickNext, type Run } from "../lib/runs";

const H = 3_600_000;
const limits = readLimits({});
const now = Date.UTC(2026, 11, 16);
const base = { now, startedAt: now - H, lastTurnAt: now, used: 0, limits };

test("値が無いときと、おかしな値のときは既定の上限になる", () => {
  for (const env of [{}, { MAX_CONTAINER_HOURS_PER_MONTH: "0", MAX_SESSION_HOURS: "-1", IDLE_MINUTES: "x" }]) {
    expect(readLimits(env)).toEqual({ monthMs: 40 * H, sessionMs: 6 * H, idleMs: 15 * 60_000, apiIdleMs: 3 * 60_000, parallelRuns: 2, runMs: 30 * 60_000, runTurns: 3, queuedRuns: 20, disabled: false });
  }
  expect(readLimits({ MAX_PARALLEL_RUNS: "0", MAX_RUN_MINUTES: "-5" })).toMatchObject({ parallelRuns: 2, runMs: 30 * 60_000 });
  expect(readLimits({ MAX_PARALLEL_RUNS: "3", MAX_RUN_MINUTES: "10" })).toMatchObject({ parallelRuns: 3, runMs: 10 * 60_000 });
});
test("ターンを確かめた直後は止めない", () => expect(stopReason(base)).toBeNull());
test("最後に確かめたターンから15分で止める", () => {
  expect(stopReason({ ...base, lastTurnAt: now - 15 * 60_000 + 1 })).toBeNull();
  expect(stopReason({ ...base, lastTurnAt: now - 15 * 60_000 })).toBe("idle");
});
test("ターンが動いていても6時間で止める", () => expect(stopReason({ ...base, startedAt: now - 6 * H })).toBe("max-session"));
test("今月の合計が上限に届いたら、動いていても止める", () => expect(stopReason({ ...base, used: 39 * H })).toBe("month-limit"));
test("停止フラグはほかより先に効く", () => expect(stopReason({ ...base, limits: { ...limits, disabled: true } })).toBe("disabled"));
test("月が変わったら0から数える", () => {
  expect(usedMs({ month: monthOf(now), ms: 5 }, now)).toBe(5);
  expect(usedMs({ month: "2026-11", ms: 5 }, now)).toBe(0);
});
test("最後にターンが動いた時刻は、動いているのを見た今か、前より新しい t3 の記録の時刻まで進め、戻さない（#72）", () => {
  const prev = now - 10 * 60_000;
  expect(turnSeenAt({ prev, now, active: true })).toBe(now);
  expect(turnSeenAt({ prev, now, active: false })).toBe(prev);
  expect(turnSeenAt({ prev, now, active: false, latest: now - 60_000 })).toBe(now - 60_000);
  expect(turnSeenAt({ prev, now, active: false, latest: now })).toBe(now);
  expect(turnSeenAt({ prev, now, active: true, latest: now - 60_000 })).toBe(now);
  expect(turnSeenAt({ prev, now, active: false, latest: prev - 1 })).toBe(prev);
});
test("t3 の記録の、今より先の時刻と数でない値は数えない（#72）", () => {
  const prev = now - 10 * 60_000;
  for (const latest of [now + 1, now + 365 * 24 * H, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, "2026-12-16T00:00:00.000Z", String(now - 60_000)])
    expect([String(latest), turnSeenAt({ prev, now, active: false, latest })]).toEqual([String(latest), prev]);
});
test("API の run だけが起こしたコンテナは、run が終わってターンも無ければ3分で止める", () => {
  expect(stopReason({ ...base, apiOnly: true, lastTurnAt: now - 3 * 60_000 + 1 })).toBeNull();
  expect(stopReason({ ...base, apiOnly: true, lastTurnAt: now - 3 * 60_000 })).toBe("idle");
  expect(stopReason({ ...base, apiOnly: false, lastTurnAt: now - 3 * 60_000 })).toBeNull();
});

// ---- 画面で変える上限
const FILE = { MAX_CONTAINER_HOURS_PER_MONTH: "40", MAX_SESSION_HOURS: "6", IDLE_MINUTES: "15", MAX_PARALLEL_RUNS: "2", MAX_RUN_MINUTES: "30" };

test("画面の値、設定ファイルの値、最初の値の順に使う", () => {
  expect(effectiveLimits({}, undefined)).toEqual({ monthlyHours: 40, sessionHours: 6, idleMinutes: 15, apiIdleMinutes: 3, parallelRuns: 2, runMinutes: 30 });
  expect(effectiveLimits({ ...FILE, IDLE_MINUTES: "20" }, {})).toMatchObject({ idleMinutes: 20 });
  expect(effectiveLimits({ ...FILE, IDLE_MINUTES: "20" }, { idleMinutes: 5 })).toMatchObject({ idleMinutes: 5, monthlyHours: 40 });
  expect(readLimits(FILE, { monthlyHours: 100, sessionHours: 12, idleMinutes: 5, apiIdleMinutes: 10, parallelRuns: 1, runMinutes: 60 })).toMatchObject({
    monthMs: 100 * H,
    sessionMs: 12 * H,
    idleMs: 5 * 60_000,
    apiIdleMs: 10 * 60_000,
    parallelRuns: 1,
    runMs: 60 * 60_000,
  });
});
test("保存された値が範囲の外なら使わない（歯止めを外す向きに倒さない）", () => {
  expect(readLimits(FILE, { monthlyHours: 100_000, parallelRuns: 9, idleMinutes: 0, runMinutes: Number.NaN })).toMatchObject({ monthMs: 40 * H, parallelRuns: 2, idleMs: 15 * 60_000, runMs: 30 * 60_000 });
});
test("範囲の外、整数でない、知らない項目は、直さずに理由を付けて断る", () => {
  expect(checkOverrides({ monthlyHours: 744, sessionHours: 24, idleMinutes: 1, apiIdleMinutes: 60, parallelRuns: 4, runMinutes: 5 })).toMatchObject({ ok: true });
  expect(checkOverrides({ idleMinutes: null })).toEqual({ ok: true, value: {} });
  const no = (input: unknown) => {
    const r = checkOverrides(input);
    if (r.ok) throw new Error(`accepted ${JSON.stringify(input)}`);
    return codeOf(r.error);
  };
  expect(no({ monthlyHours: 745 })).toBe("limit_out_of_range");
  expect(no({ monthlyHours: 0 })).toBe("limit_out_of_range");
  expect(no({ sessionHours: 25 })).toBe("limit_out_of_range");
  expect(no({ sessionHours: "6" })).toBe("limit_out_of_range");
  expect(no({ parallelRuns: 5 })).toBe("limit_out_of_range_integer");
  expect(no({ parallelRuns: 1.5 })).toBe("limit_out_of_range_integer");
  expect(no({ idleMinutes: 0 })).toBe("limit_out_of_range_integer");
  expect(no({ runMinutes: 361 })).toBe("limit_out_of_range_integer");
  expect(no({ disabled: false })).toBe("unknown_field");
  expect(no({ instanceType: "lite" })).toBe("unknown_field");
  expect(no([1])).toBe("invalid_body");
  expect(no(null)).toBe("invalid_body");
  // 断る文に範囲を入れる
  const r = checkOverrides({ monthlyHours: 1000 });
  expect(!r.ok && r.error.args).toEqual({ name: "monthlyHours", min: 1, max: 744 });
});
test("設定ファイルの disabled は、画面の値があっても止める", () => {
  expect(readLimits({ ...FILE, AGENT_CLOUD_DISABLED: "1" }, { monthlyHours: 744 }).disabled).toBe(true);
});
test("範囲の表は全部の項目を持つ", () => {
  expect(LIMIT_KEYS.sort()).toEqual(["apiIdleMinutes", "idleMinutes", "monthlyHours", "parallelRuns", "runMinutes", "sessionHours"]);
  for (const k of LIMIT_KEYS) expect(LIMIT_RANGE[k].min).toBeGreaterThan(0);
});

test("費用の目安は README の表（standard-1）と同じ", () => {
  const cents = (v: number) => Math.round(v * 100) / 100;
  expect([10, 20, 40].map((h) => cents(monthlyCost(h, "standard-1")))).toEqual([0.14, 0.77, 2.24]);
  expect(cents(hourlyCost("standard-1"))).toBe(0.07);
  expect(hourlyCost("standard-1")).toBeCloseTo(0.074, 3);
  expect(monthlyCost(1, "standard-1")).toBe(0);
  // 上の限度で使い切ったとき
  expect(cents(monthlyCost(744, "standard-1"))).toBe(54.34);
  expect(monthlyCost(40, "standard-4")).toBeGreaterThan(monthlyCost(40, "standard-1"));
});

// 上限を画面で下げたとき、動いているもの（決め: 保存では止めず、次の見回りで通常の理由で止める）
test("下げた上限は、動いているコンテナを次の見回りで止める。使った時間は消さない", () => {
  // 6分ターンの無いコンテナ: 15分では止まらないが、5分に下げれば止まる
  expect(stopReason({ ...base, lastTurnAt: now - 6 * 60_000, limits: readLimits(FILE) })).toBeNull();
  expect(stopReason({ ...base, lastTurnAt: now - 6 * 60_000, limits: readLimits(FILE, { idleMinutes: 5 }) })).toBe("idle");
  // 月の上限を使った時間より下げると、次の見回りで止まる（使った時間はそのまま比べる）
  expect(stopReason({ ...base, used: 12 * H, limits: readLimits(FILE, { monthlyHours: 10 }) })).toBe("month-limit");
  expect(stopReason({ ...base, startedAt: now - 2 * H, limits: readLimits(FILE, { sessionHours: 1 }) })).toBe("max-session");
});
test("同時の本数を下げても、動いている run は止めず、超えている間は次を始めない", () => {
  const r = (id: string, state: Run["state"]) => ({ id, state, threadId: `t:${id}` }) as Run;
  const active = [r("a", "running"), r("b", "running"), r("c", "queued")];
  expect(pickNext(active, now, 2)).toBeNull();
  expect(pickNext(active, now, readLimits(FILE, { parallelRuns: 1 }).parallelRuns)).toBeNull();
  expect(pickNext([r("a", "running"), r("c", "queued")], now, readLimits(FILE, { parallelRuns: 1 }).parallelRuns)).toBeNull();
  expect(pickNext([r("a", "done"), r("c", "queued")].filter((x) => x.state !== "done"), now, 1)?.id).toBe("c");
});
test("run の時間の上限を下げると、それを超えて動いている run は次の見回りで時間切れにする", () => {
  const running = { id: "r_1", state: "running", startedAt: now - 20 * 60_000, threadId: "t", turns: 1, answered: 0, nudged: 0, sentRunCount: 1 } as Run;
  const view = { status: "running", pendingRequestCount: 0, runCount: 1, failureText: "", lastReply: "" } as const;
  expect(nextStep(running, view, now, readLimits(FILE))).toMatchObject({ do: "wait" });
  expect(nextStep(running, view, now, readLimits(FILE, { runMinutes: 15 }))).toMatchObject({ do: "fail", error: { kind: "timeout" } });
});
test("同時に動かすコンテナの数は、既定も最小も2。1のまま動いている導入も2になる。画面から変える上限には入れない（#96）", () => {
  expect(containerLimit({})).toBe(2);
  expect(containerLimit({ MAX_CONTAINERS: "3" })).toBe(3);
  for (const v of ["1", "1.5", "0", "-1", "x", "0.5"]) expect(containerLimit({ MAX_CONTAINERS: v })).toBe(2);
  expect(LIMIT_KEYS as string[]).not.toContain("containers");
  expect(readLimits({ MAX_CONTAINERS: "3" })).toEqual(readLimits({}));
});
test("run の台に使えるのは、同時の台数より1つ少ない数まで。どの設定でも1台は使える（#50、#96）", () => {
  expect([undefined, "1", "2", "5"].map((v) => runContainerLimit({ MAX_CONTAINERS: v }))).toEqual([1, 1, 1, 4]);
});
test("台を絞って次の run を選んでも、同時の本数は全部の台を合わせて数え、同じスレッドの順番は守る（#50）", () => {
  const r = (id: string, state: Run["state"], container?: string, threadId?: string) => ({ id, state, container, threadId }) as Run;
  const onUnits = (x: Run) => x.container !== undefined;
  expect(pickNext([r("a", "running"), r("b", "queued"), r("c", "queued", "u")], now, 2, onUnits)?.id).toBe("c");
  expect(pickNext([r("a", "running"), r("b", "running", "v"), r("c", "queued", "u")], now, 2, onUnits)).toBeNull();
  expect(pickNext([r("a", "running", "u", "t"), r("b", "queued", "u", "t")], now, 3, onUnits)).toBeNull();
});
