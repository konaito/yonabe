// /api/runs の認証。Access を通った後に、画面で作った API トークン（Authorization: Bearer yon_…）を確かめる
import { workspace } from "../durable-objects/workspace";
import { errorBody, msg, pickLang, type Msg } from "./messages";
import { bearerOf } from "./runs";

export type Caller = { id: string; repo: string | null };

/** 通ればトークンの id と既定の repo、通らなければ断る応答 */
export async function caller(req: Request): Promise<Caller | Response> {
  const header = req.headers.get("authorization");
  const lang = pickLang(req.headers.get("accept-language"));
  const deny = (status: 401 | 403, error: Msg) =>
    new Response(JSON.stringify(errorBody(error, lang)), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...(status === 401 ? { "www-authenticate": "Bearer" } : {}) } });
  if (!header) return deny(401, msg("api_token_missing"));
  const value = bearerOf(header);
  if (!value) return deny(401, msg("api_token_malformed"));
  const t = await workspace().checkApiToken(value);
  return t ?? deny(403, msg("api_token_rejected"));
}
