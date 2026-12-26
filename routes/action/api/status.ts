import { defineHandler } from "void";
import { workspace, type WorkspaceStatus } from "../../../durable-objects/workspace";
import { pickLang, render } from "../../../lib/messages";

export const GET = defineHandler(async (c) => {
  const lang = pickLang(c.req.header("accept-language"));
  c.header("cache-control", "no-store");
  // log の値が unknown なので、RPC の型では never になる
  const s = (await workspace().status()) as unknown as WorkspaceStatus;
  return c.json({
    ...s,
    lastError: s.lastError && render(s.lastError, lang),
    repo: s.repo && { ...s.repo, error: s.repo.error && render(s.repo.error, lang) },
    restoreFallback: s.restoreFallback && { ...s.restoreFallback, error: render(s.restoreFallback.error, lang) },
  });
});
