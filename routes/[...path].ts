import { defineHandler } from "void";
import { unitWorkspace, workspace } from "../durable-objects/workspace";
import { containerOf, MAIN_CONTAINER } from "../lib/container";
import { errorBody, msg, pickLang } from "../lib/messages";
import { relayable } from "../lib/proxy";
import { relay as relayTo } from "../lib/relay";
import { T3_CLIENT_DIR } from "../lib/t3-client";
import { readTranscript, type TranscriptBindings } from "../lib/transcript";
import { unitContainer } from "../lib/units";

const relay = defineHandler(async (c) => {
  const req = c.req.raw;
  const lang = pickLang(c.req.header("accept-language"));
  if (!relayable(new URL(req.url).pathname)) return c.json(errorBody(msg("no_route"), lang), 404);
  return relayTo(req, {
    lang,
    ledger: workspace(),
    unit: unitWorkspace,
    sandbox: (id) => (id === MAIN_CONTAINER ? containerOf(MAIN_CONTAINER) : unitContainer(id)).openSandbox(),
    assets: { fetch: (path, headers) => c.env.ASSETS.fetch(new Request(new URL(T3_CLIENT_DIR + path, req.url), { headers })) },
    transcript: (env, thread) => readTranscript(env, thread, c.env as unknown as TranscriptBindings),
  });
});

export const GET = relay;
export const POST = relay;
export const PUT = relay;
export const PATCH = relay;
export const DELETE = relay;
