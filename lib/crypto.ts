// AES-256-GCM で包む。形式は base64(iv(12) || 暗号文)。用途ごとに HKDF で別の鍵を作り、用途の名前を認証データにも入れる
import { AppError, msg } from "./messages";

const enc = new TextEncoder();
export const toB64 = (b: Uint8Array) => btoa(Array.from(b, (x) => String.fromCharCode(x)).join(""));
export const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export type Purpose = "anthropic-api-key" | "claude-setup-token" | "github-token" | "t3-bearer" | "t3-mcp" | "mcp-server" | "mcp-oauth" | "backup-key" | "claude-config" | "repo-env" | "transcript-key";

async function keyFor(secret: string, purpose: Purpose) {
  const raw = fromB64(secret);
  if (raw.length !== 32) throw new AppError(msg("secret_invalid"));
  const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: enc.encode(`agent-cloud/${purpose}`) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(plain: string, secret: string, purpose: Purpose): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(purpose) }, await keyFor(secret, purpose), enc.encode(plain)),
  );
  const box = new Uint8Array(iv.length + ct.length);
  box.set(iv);
  box.set(ct, iv.length);
  return toB64(box);
}

export async function open(box: string, secret: string, purpose: Purpose): Promise<string> {
  const raw = fromB64(box);
  if (raw.length < 12 + 16) throw new AppError(msg("ciphertext_short"));
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.slice(0, 12), additionalData: enc.encode(purpose) },
    await keyFor(secret, purpose),
    raw.slice(12),
  );
  return new TextDecoder().decode(pt);
}
