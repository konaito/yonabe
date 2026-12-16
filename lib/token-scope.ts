// API トークンの範囲。トークンごとに run を起こせる repo と、持ち主の文（text）を受けるかを決める。
// 範囲を持たない旧トークンは、本番の流れを止めないよう全部の repo を許し、文は受けない。画面で警告して範囲を決めてもらう
import { msg, type Msg } from "./messages";
import type { ApiToken } from "./runs";

export type TokenScope = { allow: string[]; text: boolean; legacy: boolean };

const MAX_ALLOW = 20;
const ENTRY = /^(?:\*|[a-z0-9](?:[a-z0-9-]{0,38})\/(?:\*|(?!\.{1,2}$)[a-z0-9._-]{1,100}))$/;

/** 画面と API が受ける許す repo の一覧。owner/repo、owner/*、* を、空白か読点か改行で区切った文字列か配列で受ける */
export function parseAllow(input: unknown): string[] | { error: Msg } {
  const raw = typeof input === "string" ? input.split(/[\s,\u3001]+/) : Array.isArray(input) && input.every((x) => typeof x === "string") ? input : null;
  if (!raw) return { error: msg("api_token_allow_invalid") };
  const items = raw.map((s) => s.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "").toLowerCase()).filter(Boolean);
  if (items.length === 0) return { error: msg("api_token_allow_empty") };
  if (items.length > MAX_ALLOW) return { error: msg("api_token_allow_too_many", { max: MAX_ALLOW }) };
  const bad = items.find((s) => !ENTRY.test(s));
  if (bad) return { error: msg("api_token_allow_entry", { entry: bad.slice(0, 120) }) };
  return items.includes("*") ? ["*"] : [...new Set(items)];
}

/** /api/mcp に本人のログイン（Access の OAuth）で来たときの呼び手。本人は画面からも全部の repo を扱えるので範囲を持たない */
export const PERSON = "oauth";
export const PERSON_SCOPE: TokenScope = { allow: ["*"], text: false, legacy: false };

export function scopeOf(t: Pick<ApiToken, "allow" | "text">): TokenScope {
  return t.allow ? { allow: t.allow, text: t.text === true, legacy: false } : { allow: ["*"], text: false, legacy: true };
}

export function repoAllowed(allow: string[], repo: string): boolean {
  const r = repo.toLowerCase();
  const owner = r.split("/")[0];
  return allow.some((a) => a === "*" || a === r || a === `${owner}/*`);
}

export function refuseText(scope: TokenScope, text: string | null | undefined): Msg | null {
  return typeof text === "string" && !scope.text ? msg("api_token_no_text") : null;
}

/** 断るなら 403 の理由、通すなら null */
export function refuseRun(scope: TokenScope, req: { repo: string; text?: string | null }): Msg | null {
  if (!repoAllowed(scope.allow, req.repo)) return msg("api_token_out_of_scope", { repo: req.repo });
  return refuseText(scope, req.text);
}

/** セッションを見せないなら理由、見せるなら null。repo の無いセッションは、全部の repo を許すトークンにだけ見せ、ほかには無いものとして答える */
export function refuseSession(scope: TokenScope, repo: string | null): Msg | null {
  if (repo === null) return scope.allow.includes("*") ? null : msg("session_not_found");
  return refuseRun(scope, { repo });
}
