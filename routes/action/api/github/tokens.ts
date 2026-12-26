// GitHub のトークンの保存、既定の変更、削除。値は返さない、ログに出さない、エラーの文にも入れない。
// owner は、null なら全部の owner に使うもの
import { defineHandler } from "void";
import { workspace } from "../../../../durable-objects/workspace";
import { fetchOwner, fetchUser, GitHubError, parseGitHubToken, parseOwner } from "../../../../lib/github";
import { errorBody, msg, pickLang } from "../../../../lib/messages";

type Body = { owner?: unknown; token?: unknown } | null;

export const PUT = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as Body;
  const token = parseGitHubToken(body?.token);
  if ("error" in token) return c.json(errorBody(token.error, lang), 400);
  const asked = typeof body?.owner === "string" && body.owner.trim() !== "";
  const wanted = asked ? parseOwner(body?.owner) : null;
  if (asked && !wanted) return c.json(errorBody(msg("github_owner_invalid"), lang), 400);
  try {
    const user = await fetchUser(token.value);
    // fine-grained のトークンは1つの owner だけのもの。空なら、GitHub の作る画面と同じく本人のものとみなす
    const owner = wanted ? await fetchOwner(token.value, wanted) : token.kind === "fine-grained" ? user.login : null;
    await workspace().setGitHubToken({ owner, kind: token.kind, value: token.value, user });
    return c.json({ ok: true, owner, kind: token.kind });
  } catch (e) {
    if (!(e instanceof GitHubError)) throw e;
    const reason = e.status === 404 && wanted ? msg("github_owner_not_found", { owner: wanted }) : e.msg;
    return c.json(errorBody(msg("github_token_not_saved", { reason }), lang), 400);
  }
});

/** 既定のトークンを選び直す */
export const PATCH = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  const body = (await c.req.json().catch(() => null)) as Body;
  const r = await workspace().setGitHubDefault(parseOwner(body?.owner));
  return r.ok ? c.json(r, 200) : c.json({ ...r, ...errorBody(r.error, lang) }, 404);
});

export const DELETE = defineHandler(async (c) => {
  const body = (await c.req.json().catch(() => null)) as Body;
  await workspace().deleteGitHubToken(parseOwner(body?.owner));
  return c.json({ ok: true });
});
