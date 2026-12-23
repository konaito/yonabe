// 退避。コンテナの中の保存したものを暗号化したまま R2 に置き、起こすときに新しいものから戻す
import { createStorage } from "void/storage";
import type { Container, MAIN_CONTAINER } from "./container";
import { open, seal, toB64 } from "./crypto";
import { AppError, msg, textOf, type Text } from "./messages";
import { message } from "./redact";

/** broken は、戻そうとして戻せなかったもの。次からは試さず、次に保存したときに消す */
export type Backup = { object: string; keyBox: string; size: number; at: number; live: boolean; broken?: boolean };
/** 一番新しい退避を戻せず、古いものから戻したときの記録。画面に出す */
export type RestoreFallback = { at: number; from: number; skipped: number; error: Text };

/** 退避を戻す段の内訳。sendMs は R2 から読みながらコンテナへ送る時間、checkMs は認証タグの確認、unpackMs は復号と展開 */
export type RestoreTiming = { size: number; sendMs: number; checkMs: number; unpackMs: number };

const KEEP_BACKUPS = 3;
export const backupPrefix = (id: string) => `workspaces/${id}/`;
const MAIN: typeof MAIN_CONTAINER = "main";
const ownBackup = (id: string, object: string) => object.startsWith(backupPrefix(id)) || (id === MAIN && !object.startsWith("workspaces/"));

export class Backups {
  /** 最後の restoreLatest で戻した退避の内訳 */
  restored?: RestoreTiming;

  constructor(
    private readonly kv: DurableObjectStorage,
    private readonly env: { AGENT_CLOUD_SECRET: string; STORAGE: R2Bucket },
    private readonly id: string,
    private readonly container: Container,
    private readonly note: (event: string, data?: Record<string, unknown>) => Promise<void>,
  ) {}

  /**
   * 新しい退避から順に戻す。戻せなかったものには印を付け、次に古いものを試す。
   * 退避があるのに1つも戻せなければ投げる。空のまま起こすと、空の退避で古いものを押し出すため
   */
  async restoreLatest(): Promise<number> {
    this.restored = undefined;
    const list = (await this.kv.get<Backup[]>("backups")) ?? [];
    const usable = list.filter((b) => !b.broken);
    if (!usable.length) {
      if (list.length) throw new AppError(msg("backups_broken"));
      return 0;
    }
    const errors: Text[] = [];
    for (const b of usable) {
      try {
        // 別の台の退避を戻すと、2台が同じ T3 Code の environmentId を名乗る（#32、#44）。workspaces/ の外の名前は、それより前の main のもの
        if (!ownBackup(this.id, b.object)) throw new AppError(msg("backup_other_container", { object: b.object }));
        const obj = await createStorage(this.env.STORAGE).get(b.object);
        if (!obj) throw new AppError(msg("backup_missing", { object: b.object }));
        this.restored = await this.container.restore(obj.body, await open(b.keyBox, this.env.AGENT_CLOUD_SECRET, "backup-key"));
      } catch (e) {
        errors.push(textOf(e));
        await this.note("restore-failed", { object: b.object, error: message(e) });
        const now = (await this.kv.get<Backup[]>("backups")) ?? [];
        await this.kv.put("backups", now.map((x) => (x.object === b.object ? { ...x, broken: true } : x)));
        continue;
      }
      if (errors.length) {
        await this.kv.put("restoreFallback", { at: Date.now(), from: b.at, skipped: errors.length, error: errors[0] } satisfies RestoreFallback);
        await this.note("restore-fallback", { from: b.object, skipped: errors.length });
      }
      return b.at;
    }
    throw new AppError(msg("backup_restore_failed", { count: errors.length, reason: errors[0] }));
  }

  async saveTo(live: boolean) {
    const t0 = Date.now();
    const key = toB64(crypto.getRandomValues(new Uint8Array(32)));
    const saved = await this.container.save(live, key, this.id === MAIN);
    const object = `${backupPrefix(this.id)}${new Date(t0).toISOString()}.bin`;
    const bucket = createStorage(this.env.STORAGE);
    const { readable, writable } = new FixedLengthStream(saved.size);
    const [put] = await Promise.all([bucket.put(object, readable), (await this.container.readSaved()).pipeTo(writable)]);
    if (put?.size !== saved.size) throw new AppError(msg("backup_size_mismatch", { got: put?.size ?? 0, want: saved.size }));
    const before = (await this.kv.get<Backup[]>("backups")) ?? [];
    const all: Backup[] = [{ object, keyBox: await seal(key, this.env.AGENT_CLOUD_SECRET, "backup-key"), size: saved.size, at: t0, live }, ...before];
    // 壊れた退避は数に入れずに消す。戻せる新しい3つを残す
    const keep = all.filter((b) => !b.broken).slice(0, KEEP_BACKUPS);
    await this.kv.put("backups", keep);
    // 戻すのを断った別の台の退避にも broken が付く。控えからは外すが、持ち主の台の退避なので R2 からは消さない（#44）
    for (const old of all.filter((b) => !keep.includes(b) && ownBackup(this.id, b.object))) await bucket.delete(old.object);
    await this.note("saved", { live, size: saved.size, packMs: saved.ms, totalMs: Date.now() - t0 });
  }
}
