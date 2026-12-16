// Claude の認証の情報。受けるのは次の2種類で、保存できるのはどちらか1つ。
//   api-key      Claude Console の API キー。ANTHROPIC_API_KEY として渡す
//   setup-token  claude setup-token が出す1年もののトークン。CLAUDE_CODE_OAUTH_TOKEN として渡す
// Claude Code は ANTHROPIC_API_KEY を先に使うので、両方を同時に渡さない（code.claude.com/docs/en/authentication）。
//
// sk-ant-usr は Console の Personal key と見ているが、名前からの推定（公式の文書に頭の文字列の記述は無い）。
import { msg, type Msg } from "./messages";

export type ClaudeKind = "api-key" | "setup-token";
export type ClaudeAuth = { kind: ClaudeKind; value: string };
/** kind が無いのは、setup-token を受ける前に保存した API キー */
export type StoredKey = { box: string; savedAt: number; kind?: ClaudeKind };
export const CLAUDE_PURPOSE = { "api-key": "anthropic-api-key", "setup-token": "claude-setup-token" } as const;

const API_RE = /^sk-ant-(api|usr)(\d{2})?-[A-Za-z0-9_-]{20,}$/;
const OAT_RE = /^sk-ant-oat(\d{2})?-[A-Za-z0-9_-]{20,}$/;

/** エラーの文に入力の値を入れない。端末で折り返したトークンを写すと改行が混ざるので、空白は除く */
export function parseClaudeAuth(input: unknown): ClaudeAuth | { error: Msg } {
  const s = typeof input === "string" ? input.replace(/\s+/g, "") : "";
  if (API_RE.test(s)) return { kind: "api-key", value: s };
  if (OAT_RE.test(s)) return { kind: "setup-token", value: s };
  return { error: msg("claude_auth_invalid") };
}

/**
 * API キーは、課金されない GET /v1/models が通ることを確かめる。通ったと確かめられなければ保存させない。
 * setup-token を単独で確かめる方法は公式の文書に無いので、形だけを見て通す。動くかは最初のターンで分かる
 */
export async function checkClaudeAuth(a: ClaudeAuth, fetchFn: typeof fetch = fetch): Promise<{ ok: true } | { ok: false; error: Msg }> {
  if (a.kind === "setup-token") return { ok: true };
  let status: number;
  try {
    const r = await fetchFn("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": a.value, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(15_000),
    });
    status = r.status;
    await r.body?.cancel();
  } catch {
    return { ok: false, error: msg("claude_unreachable") };
  }
  if (status === 200) return { ok: true };
  if (status === 401 || status === 403) return { ok: false, error: msg("claude_key_rejected") };
  return { ok: false, error: msg("claude_key_unchecked", { status }) };
}
