// コンテナの設定。画面で選び、Durable Object に置く。デプロイなしで次の見回りから効き、動いているコンテナは止めない。
// /yonabe/api/ の下なので、人のログインでだけ届く（lib/access.ts）。API トークンと run の Access アプリからは変えられない
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";
import { errorBody, pickLang } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  c.header("cache-control", "no-store");
  return c.json(await workspace().settings());
});

/** { limits: { idleMinutes: 10, … } } で画面の値を丸ごと置き換える。null か省いた項目は設定ファイルの値を使う */
export const PUT = defineHandler(async (c) => {
  const body = (await c.req.json().catch(() => null)) as { limits?: unknown } | null;
  const r = await workspace().setLimits(body?.limits ?? null);
  return r.ok ? c.json(r) : c.json({ ...r, ...errorBody(r.error, pickLang(c.req.header("accept-language"))) }, 400);
});

/** 画面の値を消し、設定ファイルの値に戻す */
export const DELETE = defineHandler(async (c) => {
  const r = await workspace().setLimits({});
  return r.ok ? c.json(r) : c.json({ ...r, ...errorBody(r.error, pickLang(c.req.header("accept-language"))) }, 400);
});
