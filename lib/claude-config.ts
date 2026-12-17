// docs/10 と docs/03 の「main の設定を写す」
import { createStorage } from "void/storage";
import type { Container } from "./container";
import { open, seal, toB64 } from "./crypto";
import { AppError, msg } from "./messages";
import { message } from "./redact";

export type ClaudeCopy = { object: string; keyBox: string; size: number; at: number };
/** copies は新しい順 */
export type ClaudeConfig = { fingerprint: string; copies: ClaudeCopy[] };
type Env = { AGENT_CLOUD_SECRET: string; STORAGE: R2Bucket };
type Note = (event: string, data?: Record<string, unknown>) => Promise<void>;

export const CLAUDE_CONFIG_PREFIX = "claude-config/";
/** 台が読んでいる途中の写しを消さないよう、1つ前も残す */
const KEEP = 2;

export async function saveClaudeConfig(kv: Pick<DurableObjectStorage, "get" | "put">, env: Env, container: Pick<Container, "saveClaudeConfig" | "readClaudeConfig">, note: Note) {
  const t0 = Date.now();
  const before = await kv.get<ClaudeConfig>("claudeConfig");
  const key = toB64(crypto.getRandomValues(new Uint8Array(32)));
  const made = await container.saveClaudeConfig(before?.fingerprint ?? "", key);
  if (!made.changed) return;
  const object = `${CLAUDE_CONFIG_PREFIX}${new Date(t0).toISOString()}.bin`;
  const bucket = createStorage(env.STORAGE);
  const { readable, writable } = new FixedLengthStream(made.size);
  const [put] = await Promise.all([bucket.put(object, readable), (await container.readClaudeConfig()).pipeTo(writable)]);
  if (put?.size !== made.size) throw new AppError(msg("backup_size_mismatch", { got: put?.size ?? 0, want: made.size }));
  const all: ClaudeCopy[] = [{ object, keyBox: await seal(key, env.AGENT_CLOUD_SECRET, "claude-config"), size: made.size, at: t0 }, ...(before?.copies ?? [])];
  await kv.put("claudeConfig", { fingerprint: made.fingerprint, copies: all.slice(0, KEEP) } satisfies ClaudeConfig);
  for (const old of all.slice(KEEP)) if (old.object.startsWith(CLAUDE_CONFIG_PREFIX)) await bucket.delete(old.object);
  await note("claude-config-saved", { size: made.size, settings: made.settings, totalMs: Date.now() - t0 });
}

/** 広げられなくても投げない。写しが無くても run は今までどおり動くので、台の起動を止めない */
export async function applyClaudeConfig(config: ClaudeConfig | undefined, env: Env, container: Pick<Container, "applyClaudeConfig">, note: Note): Promise<boolean> {
  if (!config?.copies.length) return false;
  const errors: string[] = [];
  for (const c of config.copies) {
    try {
      const obj = await createStorage(env.STORAGE).get(c.object);
      if (!obj) throw new AppError(msg("backup_missing", { object: c.object }));
      await container.applyClaudeConfig(obj.body, await open(c.keyBox, env.AGENT_CLOUD_SECRET, "claude-config"));
      return true;
    } catch (e) {
      errors.push(message(e));
    }
  }
  await note("claude-config-failed", { errors });
  return false;
}
