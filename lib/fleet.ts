// 台帳（durable-objects/workspace.ts の main）が持つ、main 以外の台の控えと、起動を許す判断（#32、docs/10-containers.md）
import type { Applied, Payload, UnitApi, UnitStart } from "./box";
import type { MAIN_CONTAINER } from "./container";
import type { Result, Session } from "./lifecycle";
import { monthOf, usedMs, type Limits, type StopReason, type Usage } from "./limits";
import { AppError, msg, type Msg } from "./messages";
import { message } from "./redact";

const MAIN: typeof MAIN_CONTAINER = "main";

export type UnitEntry = {
  session: string;
  startedAt: number;
  seenAt: number;
  checkedAt?: number;
  /** 台に届かなかった止める指示（#48） */
  stop?: StopReason;
};
export type Units = Record<string, UnitEntry>;
/** T3 Code の environmentId からコンテナの id へ。止まった台の会話を開いたときに起こす台を探すので、台を止めても残す */
export type Environments = Record<string, string>;
export type UnitState = { phase: Session["phase"] | "none"; session: string | null; unsettled: { session: string; ranMs: number; reason?: StopReason } | null };

export const STALE_MS = 3 * 60_000;
const TICK_MS = 60_000;
/** getSandbox は小文字に直し、1〜63文字だけを受ける（#25） */
const UNIT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const isUnitId = (id: string) => UNIT_ID.test(id) && id !== MAIN;
/** 台の Durable Object の名前。台帳の名前（main）と重ならない */
export const unitName = (id: string) => `container:${id}`;

const up = (s: Session | undefined) => s !== undefined && s.phase !== "stopped";
const since = (now: number, at: number) => Math.max(0, now - at);

export function usedBy(a: { now: number; usage: Usage | undefined; main: Session | undefined; units: Units; except?: string }): number {
  let ms = usedMs(a.usage, a.now);
  if (a.except !== MAIN && up(a.main)) ms += since(a.now, a.main!.startedAt);
  for (const [id, u] of Object.entries(a.units)) if (id !== a.except) ms += since(a.now, u.startedAt);
  return ms;
}

export type Admission = { ok: true; running: boolean } | { ok: false; error: Msg };
export function admit(a: { id: string; now: number; usage: Usage | undefined; main: Session | undefined; units: Units; limits: Limits; max: number }): Admission {
  if (a.id === MAIN ? up(a.main) : a.id in a.units) return { ok: true, running: true };
  if (a.limits.disabled) return { ok: false, error: msg("disabled") };
  if ((up(a.main) ? 1 : 0) + Object.keys(a.units).length >= a.max) return { ok: false, error: msg("container_limit", { max: a.max }) };
  if (usedBy({ ...a, except: a.id }) >= a.limits.monthMs) return { ok: false, error: msg("month_limit", { hours: a.limits.monthMs / 3_600_000 }) };
  return { ok: true, running: false };
}

export function settle(a: { units: Units; usage: Usage | undefined; id: string; session: string; ranMs: number; now: number }): { units: Units; usage: Usage } | null {
  const u = a.units[a.id];
  if (!u || u.session !== a.session) return null;
  const { [a.id]: _done, ...units } = a.units;
  const ran = Math.min(Math.max(0, a.ranMs), since(a.now, u.startedAt));
  return { units, usage: { month: monthOf(a.now), ms: usedMs(a.usage, a.now) + ran } };
}

/** 台から届かなかった時間が分からないときは、最後の知らせから1分を足して多めに数える。月の上限は費用の歯止めなので、少なく数えない */
export function afterCheck(u: UnitEntry, s: UnitState): { settle: number } | null {
  if (s.phase === "none" || s.session !== u.session) return s.phase === "none" || s.phase === "stopped" ? { settle: 0 } : null;
  if (s.phase !== "stopped") return null;
  return { settle: s.unsettled?.session === u.session ? s.unsettled.ranMs : since(u.seenAt + TICK_MS, u.startedAt) };
}

export const staleUnits = (units: Units, now: number) =>
  Object.entries(units)
    .filter(([, u]) => now - u.seenAt > STALE_MS && now - (u.checkedAt ?? 0) > STALE_MS)
    .map(([id]) => id);

/** 2台が同じ environmentId を名乗ると lib/routing.ts が行き先を見分けられないので、別の台の値は上書きしない */
export function recordEnvironment(envs: Environments, id: string, env: string): { next: Environments; conflict: string | null } {
  const owner = envs[env];
  if (owner !== undefined && owner !== id) return { next: envs, conflict: owner };
  const next = Object.fromEntries(Object.entries(envs).filter(([, c]) => c !== id));
  next[env] = id;
  return { next, conflict: null };
}

type Kv = Pick<DurableObjectStorage, "get" | "put" | "delete">;
export type FleetDeps = {
  kv: Kv;
  limits(): Promise<Limits>;
  main(): Promise<Session | undefined>;
  max: number;
  unit(id: string): UnitApi;
  note(event: string, data: Record<string, unknown>): Promise<void>;
  /** 台の起動が1つ終わった。枠を外す前に呼ぶので、この中では同じ台が起き直さない */
  stopped(id: string, reason: StopReason): Promise<void>;
  waitUntil(p: Promise<unknown>): void;
};

/** 数える、決める、枠を取るは serial の中で storage だけを使い、台を呼ばない。台を待つ間に、別の起動が同じ枠を数えないため */
export class Fleet {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly d: FleetDeps) {}

  serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.queue.then(f);
    this.queue = run.catch(() => {});
    return run;
  }
  async units(): Promise<Units> {
    return (await this.d.kv.get<Units>("boxes")) ?? {};
  }
  private async putUnits(u: Units) {
    if (Object.keys(u).length) await this.d.kv.put("boxes", u);
    else await this.d.kv.delete("boxes");
  }
  private async patch(id: string, session: string | null, p: Partial<UnitEntry>): Promise<boolean> {
    const cur = await this.units();
    if (!cur[id] || (session !== null && cur[id].session !== session)) return false;
    await this.putUnits({ ...cur, [id]: { ...cur[id], ...p } });
    return true;
  }
  private usage() {
    return this.d.kv.get<Usage>("usage");
  }

  async admission(id: string) {
    const now = Date.now();
    const [usage, main, units, limits] = await Promise.all([this.usage(), this.d.main(), this.units(), this.d.limits()]);
    return { ...admit({ id, now, usage, main, units, limits, max: this.d.max }), now, usage, main, units, limits };
  }

  async start(id: string, apiOnly = false): Promise<Result> {
    if (!isUnitId(id)) return { ok: false, error: msg("container_id_invalid") };
    await this.check(await this.units(), Date.now());
    const r = await this.serial(async () => {
      const a = await this.admission(id);
      if (!a.ok || a.running) return a;
      const start: UnitStart = { id, session: crypto.randomUUID(), apiOnly, limits: a.limits, used: usedBy({ ...a, except: id }) };
      await this.putUnits({ ...a.units, [id]: { session: start.session, startedAt: a.now, seenAt: a.now } });
      return { ok: true as const, start };
    });
    if (!r.ok) return { ok: false, error: r.error };
    if (!("start" in r)) return this.alreadyUp(id);
    try {
      const started = await this.d.unit(id).unitStart(r.start);
      if (!started.ok) await this.serial(() => this.release(id, r.start.session));
      const told = (await this.units())[id];
      if (told?.session === r.start.session && told.stop) await this.stop(id, told.stop);
      return started;
    } catch (e) {
      await this.d.note("unit-start-failed", { container: id, error: message(e) });
      return { ok: false, error: msg("container_unreachable") };
    }
  }

  /** 台帳が数えている台。止めている途中なら、起きないので断る。止まり終えた知らせ（closed）の後なら起きる */
  private async alreadyUp(id: string): Promise<Result> {
    try {
      return (await this.d.unit(id).unitCheck()).phase === "stopping" ? { ok: false, error: msg("container_stopping") } : { ok: true };
    } catch (e) {
      await this.d.note("unit-check-failed", { container: id, error: message(e) });
      return { ok: false, error: msg("container_unreachable") };
    }
  }

  /**
   * false は、止めるものが無いときだけ返す。台帳が数えている台が受けなければ（届かない、start がまだ届いていない）、
   * 指示を控え、台の次の見回りで止めさせる
   */
  async stop(id: string, reason: StopReason): Promise<boolean> {
    const u = (await this.units())[id];
    try {
      if ((await this.d.unit(id).unitStop(reason)).ok) return true;
    } catch (e) {
      await this.d.note("unit-stop-failed", { container: id, error: message(e) });
    }
    return u !== undefined && this.serial(() => this.patch(id, u.session, { stop: reason }));
  }

  /** 続きの run が並んだことを、動いている台に知らせる。届かなくても、台の次の見回りが拾う */
  async wake(id: string): Promise<void> {
    await this.d.unit(id).unitWake().catch((e) => this.d.note("unit-wake-failed", { container: id, error: message(e) }));
  }
  async stopThread(id: string, threadId: string): Promise<void> {
    if (id in (await this.units())) await this.d.unit(id).unitStopThread(threadId);
  }
  async cleanTask(id: string, run: string): Promise<void> {
    if (id in (await this.units())) await this.d.unit(id).unitCleanTask(run);
  }

  /** 保存していない作業が消えるので、台帳からはコンテナを消さない。台の alarm が無ければ台が予約し直す */
  check(units: Units, now: number): Promise<void> {
    const ids = staleUnits(units, now);
    if (!ids.length) return Promise.resolve();
    const run = (async () => {
      for (const id of ids) {
        await this.serial(() => this.patch(id, null, { checkedAt: now }));
        let state: UnitState;
        try {
          state = await this.d.unit(id).unitCheck();
        } catch (e) {
          await this.d.note("unit-check-failed", { container: id, error: message(e) });
          continue;
        }
        const seen = (await this.units())[id];
        if (seen && state.phase === "stopped" && state.session === seen.session) await this.d.stopped(id, state.unsettled?.reason ?? "lost");
        await this.serial(async () => {
          const cur = await this.units();
          const u = cur[id];
          const d = u ? afterCheck(u, state) : null;
          if (!u || !d) return;
          if (await this.settle(cur, id, u.session, d.settle)) await this.d.note("unit-settled", { container: id, phase: state.phase, ranMs: d.settle });
        });
      }
    })();
    this.d.waitUntil(run);
    return run;
  }
  private async release(id: string, session: string) {
    const cur = await this.units();
    if (cur[id]?.session !== session) return;
    const { [id]: _gone, ...rest } = cur;
    await this.putUnits(rest);
  }
  private async settle(units: Units, id: string, session: string, ranMs: number) {
    const done = settle({ units, usage: await this.usage(), id, session, ranMs, now: Date.now() });
    if (!done) return false;
    await this.putUnits(done.units);
    await this.d.kv.put("usage", done.usage);
    return true;
  }

  /** 置く値は台ごとに決める。null を返した台には置かない。設定の台には、外部の MCP、GitHub、repo の環境変数を配らない（docs/11） */
  async push(payload: (id: string) => Promise<Payload | null>) {
    for (const id of Object.keys(await this.units())) {
      const p = await payload(id);
      if (!p) continue;
      let r: Applied;
      try {
        r = await this.d.unit(id).unitApply(p);
      } catch (e) {
        r = { ok: false, error: message(e), stopped: false };
      }
      if (!r.ok) await this.d.note("unit-apply-failed", { container: id, what: p.what, error: r.error, stopped: r.stopped });
    }
  }

  async environment(id: string, environment: string | null): Promise<string | null> {
    if (!environment) {
      await this.d.note("environment-unread", { container: id });
      return null;
    }
    const other = await this.serial(async () => {
      const before = (await this.d.kv.get<Environments>("environments")) ?? {};
      const r = recordEnvironment(before, id, environment);
      if (!r.conflict && before[environment] !== id) await this.d.kv.put("environments", r.next);
      return r.conflict;
    });
    if (other) await this.d.note("environment-conflict", { container: id, other, environment });
    return other;
  }

  async known(id: string, session?: string) {
    const u = (await this.units())[id];
    if (!u || (session !== undefined && u.session !== session)) throw new AppError(msg("container_lost"));
    return u;
  }

  async beat(id: string, session: string): Promise<{ stop: StopReason | null; limits: Limits; used: number }> {
    const now = Date.now();
    const limits = await this.d.limits();
    const units = await this.units();
    if (units[id]?.session !== session) return { stop: "lost", limits, used: 0 };
    await this.serial(() => this.patch(id, session, { seenAt: now }));
    this.check({ ...units, [id]: { ...units[id], seenAt: now } }, now);
    return { stop: units[id].stop ?? null, limits, used: usedBy({ now, usage: await this.usage(), main: await this.d.main(), units, except: id }) };
  }
  async ready(id: string, session: string, environment: string | null) {
    await this.known(id, session);
    return this.environment(id, environment);
  }
  async closed(id: string, session: string, ranMs: number, reason: StopReason = "lost"): Promise<void> {
    if ((await this.units())[id]?.session === session) await this.d.stopped(id, reason);
    await this.serial(async () => {
      await this.settle(await this.units(), id, session, ranMs);
    });
  }
}
