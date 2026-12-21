// 費用の歯止めと、止めるかどうかの判断。DO から切り離して test/limits.test.ts で確かめる
import { msg, type Msg } from "./messages";

export type Limits = {
  monthMs: number;
  sessionMs: number;
  idleMs: number;
  /** API の run が起こしたコンテナで、run が全部終わり、ターンも無いときに止めるまで */
  apiIdleMs: number;
  /** 同時に動かす run の数。全部の台を合わせて数える */
  parallelRuns: number;
  /** run 1件の時間の上限 */
  runMs: number;
  /** run 1件で送るターンの上限（最初の依頼、質問への答え、PR の催促） */
  runTurns: number;
  /** 順番待ちの run の上限 */
  queuedRuns: number;
  disabled: boolean;
};
const HOUR = 3_600_000;

/** 値が無い、数でない、0以下のときは既定に戻す。歯止めが外れる向きには倒さない */
const num = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** 画面から変えられる値。単位は名前のとおり（時間か分か本数） */
export type LimitKey = "monthlyHours" | "sessionHours" | "idleMinutes" | "apiIdleMinutes" | "parallelRuns" | "runMinutes";
export type LimitValues = Record<LimitKey, number>;
/** 画面で保存した値。無い項目は設定ファイルの値を使う */
export type Overrides = Partial<LimitValues>;

/**
 * 画面で選べる範囲。上の限度は費用の歯止めを外さないために置く。
 *   - monthlyHours 744: 31日 × 24時間。1台が1か月動き続けても届かない値で、これより上は歯止めにならない
 *   - sessionHours 24: 1日。放っておかれたまま日をまたいで動き続けないようにする
 *   - idleMinutes 240、apiIdleMinutes 60: ターンの無いコンテナが動き続ける時間を数時間に抑える。下は alarm の間隔の1分
 *   - parallelRuns 4: 設定ファイルと同じ。全部のコンテナを合わせて、同時に動かす数
 *   - runMinutes 360: 既定の sessionHours（6時間）と同じ。下の5分は repo を開くのにかかる時間
 */
export const LIMIT_RANGE: Record<LimitKey, { min: number; max: number; integer: boolean }> = {
  monthlyHours: { min: 1, max: 744, integer: false },
  sessionHours: { min: 0.5, max: 24, integer: false },
  idleMinutes: { min: 1, max: 240, integer: true },
  apiIdleMinutes: { min: 1, max: 60, integer: true },
  parallelRuns: { min: 1, max: 4, integer: true },
  runMinutes: { min: 5, max: 360, integer: true },
};
export const LIMIT_KEYS = Object.keys(LIMIT_RANGE) as LimitKey[];

const inRange = (k: LimitKey, v: unknown): v is number => {
  const r = LIMIT_RANGE[k];
  return typeof v === "number" && Number.isFinite(v) && v >= r.min && v <= r.max && (!r.integer || Number.isInteger(v));
};

/** 設定ファイル（Worker の vars）の値。書いていなければ最初の値 */
export function fileLimits(env: Record<string, unknown>): LimitValues {
  return {
    monthlyHours: num(env.MAX_CONTAINER_HOURS_PER_MONTH, 40),
    sessionHours: num(env.MAX_SESSION_HOURS, 6),
    idleMinutes: num(env.IDLE_MINUTES, 15),
    apiIdleMinutes: 3,
    parallelRuns: Math.floor(num(env.MAX_PARALLEL_RUNS, 2)),
    runMinutes: num(env.MAX_RUN_MINUTES, 30),
  };
}

/** 画面の値、設定ファイルの値、最初の値の順に使う。保存した値が範囲の外なら（古い版が保存したなど）使わない */
export function effectiveLimits(env: Record<string, unknown>, o: Overrides | undefined): LimitValues {
  const v = fileLimits(env);
  for (const k of LIMIT_KEYS) if (inRange(k, o?.[k])) v[k] = o[k] as number;
  return v;
}

export function readLimits(env: Record<string, unknown>, o?: Overrides): Limits {
  const v = effectiveLimits(env, o);
  return {
    monthMs: v.monthlyHours * HOUR,
    sessionMs: v.sessionHours * HOUR,
    idleMs: v.idleMinutes * 60_000,
    apiIdleMs: v.apiIdleMinutes * 60_000,
    parallelRuns: v.parallelRuns,
    runMs: v.runMinutes * 60_000,
    runTurns: 3,
    queuedRuns: 20,
    disabled: env.AGENT_CLOUD_DISABLED === "1",
  };
}

/** 同時に動かすコンテナの数の、既定と最小。入口の main と、専用の台の1台（#96） */
export const MIN_CONTAINERS = 2;

/**
 * 同時に動かすコンテナの数。設定ファイル（limits.containers）にだけ置き、画面からは変えない。
 * 1を書いた設定は lib/settings.ts が断る。値の無い導入と1のまま動いている導入は、起動を断らずに最小で動かす
 */
export const containerLimit = (env: Record<string, unknown>) => Math.max(MIN_CONTAINERS, Math.floor(num(env.MAX_CONTAINERS, MIN_CONTAINERS)));

/** 同時に動かす、run の台の数。1台は、いつも入口の main のために空けておく。run が枠を使い切ると、人が画面を開けないため（docs/10） */
export const runContainerLimit = (env: Record<string, unknown>) => containerLimit(env) - 1;

/**
 * 画面から届いた値を確かめる。範囲の外は直さずに断る。null は「設定ファイルの値を使う」。
 * disabled は受け取らない（設定ファイルにだけ置く、費用の歯止めの最後の手段）
 */
export function checkOverrides(input: unknown): { ok: true; value: Overrides } | { ok: false; error: Msg } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, error: msg("invalid_body") };
  const value: Overrides = {};
  for (const [k, v] of Object.entries(input)) {
    if (!(k in LIMIT_RANGE)) return { ok: false, error: msg("unknown_field", { name: k }) };
    if (v === null) continue;
    const key = k as LimitKey;
    const r = LIMIT_RANGE[key];
    if (!inRange(key, v)) return { ok: false, error: msg(r.integer ? "limit_out_of_range_integer" : "limit_out_of_range", { name: k, min: r.min, max: r.max }) };
    value[key] = v;
  }
  return { ok: true, value };
}

/** Cloudflare のコンテナの大きさ（https://developers.cloudflare.com/containers/pricing/、2026-12-07 の版） */
export const INSTANCE_SPECS = {
  lite: { vcpu: 1 / 16, memoryGiB: 0.25, diskGB: 2 },
  basic: { vcpu: 1 / 4, memoryGiB: 1, diskGB: 4 },
  "standard-1": { vcpu: 1 / 2, memoryGiB: 4, diskGB: 8 },
  "standard-2": { vcpu: 1, memoryGiB: 6, diskGB: 12 },
  "standard-3": { vcpu: 2, memoryGiB: 8, diskGB: 16 },
  "standard-4": { vcpu: 4, memoryGiB: 12, diskGB: 20 },
} as const;
export type InstanceType = keyof typeof INSTANCE_SPECS;
export const isInstanceType = (v: unknown): v is InstanceType => typeof v === "string" && Object.hasOwn(INSTANCE_SPECS, v);

/**
 * 費用の目安の材料。1時間あたりの最大の額（CPU を使い切ったとき）と、Workers Paid に含まれる月の無料分（ドル）。
 * 単価は公式の料金（メモリ $0.0000025/GiB 秒、CPU $0.000020/vCPU 秒、ディスク $0.00000007/GB 秒、
 * 無料分は月 25 GiB 時、375 vCPU 分、200 GB 時）。画面の script も同じ式で計算する
 */
export function costRates(type: InstanceType): { perHour: number; free: number }[] {
  const s = INSTANCE_SPECS[type];
  const mem = 0.0000025 * 3600;
  const cpu = 0.00002 * 3600;
  const disk = 0.00000007 * 3600;
  return [
    { perHour: s.memoryGiB * mem, free: 25 * mem },
    { perHour: s.vcpu * cpu, free: (375 / 60) * cpu },
    { perHour: s.diskGB * disk, free: 200 * disk },
  ];
}
/** その時間を1か月で使い切ったときの、$5 の Workers Paid に足される最大の額（ドル）。ほかのアプリが無料分を使っていない前提 */
export const monthlyCost = (hours: number, type: InstanceType) => costRates(type).reduce((a, r) => a + Math.max(0, hours * r.perHour - r.free), 0);
/** 1時間あたりの最大の額。無料分を引かない */
export const hourlyCost = (type: InstanceType) => costRates(type).reduce((a, r) => a + r.perHour, 0);

/** UTC の暦月 */
export const monthOf = (now: number) => new Date(now).toISOString().slice(0, 7);

export type Usage = { month: string; ms: number };
/** 今月の使った時間。月が変わっていれば0から数える */
export const usedMs = (u: Usage | undefined, now: number) => (u && u.month === monthOf(now) ? u.ms : 0);

export type StopReason = "idle" | "max-session" | "month-limit" | "disabled" | "user" | "key-changed" | "lost" | "boot-failed" | "env-conflict";

/**
 * 最後にターンが動いた時刻。見回りで動いているのを見たか、コンテナの t3 の記録（latest）に前より新しいターンがあれば進める（#72）。
 * latest は会話が書き換えられる DB から読むので、今より先の時刻と数でない値は数えない。少し先なだけなら、次の見回りで数える
 */
export function turnSeenAt(a: { prev: number; now: number; active: boolean; latest?: unknown }): number {
  return Math.max(a.prev, recordedTurnAt(a.latest, a.now) ?? a.prev, a.active ? a.now : a.prev);
}

export const recordedTurnAt = (latest: unknown, now: number) => (typeof latest === "number" && Number.isFinite(latest) && latest <= now ? latest : undefined);

/**
 * 動いているコンテナを止める理由。無ければ null。
 * apiOnly は、API の run が起こし、人が起動も repo を開く操作もしていないこと。run が全部終われば apiIdleMs で止める
 */
export function stopReason(a: { now: number; startedAt: number; lastTurnAt: number; used: number; limits: Limits; apiOnly?: boolean }): StopReason | null {
  const ran = a.now - a.startedAt;
  if (a.limits.disabled) return "disabled";
  if (a.used + ran >= a.limits.monthMs) return "month-limit";
  if (ran >= a.limits.sessionMs) return "max-session";
  if (a.now - a.lastTurnAt >= (a.apiOnly ? Math.min(a.limits.apiIdleMs, a.limits.idleMs) : a.limits.idleMs)) return "idle";
  return null;
}
