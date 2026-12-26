// run API を MCP の道具として出す。認証は middleware と mcpCaller が先に済ませ、ここへは通った要求だけが来る。
// run の道具は4つ。PR への続き（pr、text）は、任意の文を full-access のスレッドへ送る口になるので入れない。
// ほかに、セッションとコンテナと上限を読むだけの道具が3つある。返す項目は lib/meta.ts が決める
import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { CreateRunResult } from "../durable-objects/workspace";
import { mcpChallenge } from "./access";
import { STATES as SESSION_STATES, type HistoryQuery, type Session } from "./history";
import { errorBody, msg, pickLang, type Lang, type Text } from "./messages";
import { publicSession, publicStatus, runMeta, type StatusSource } from "./meta";
import type { Caller } from "./runs-auth";
import { PERSON } from "./token-scope";
import { parseRunRequest, publicRun, STATES, type Run, type RunRequest, type RunState } from "./runs";

export type RunsBackend = {
  createRun(req: RunRequest, tokenId: string, idempotencyKey: string | null): Promise<CreateRunResult>;
  runs(q: { repo?: string; state?: RunState; source?: string; limit?: number; tokenId: string }): Promise<Run[]>;
  run(id: string, tokenId: string): Promise<{ status: 200; run: Run } | { status: 403 | 404; error: Text }>;
  cancelRun(id: string, tokenId: string): Promise<{ ok: boolean; run?: Run; error?: Text; forbidden?: true }>;
};
/** 読むだけの道具が使う DO のメソッド。どれもコンテナを起こさない */
export type MetaBackend = {
  listSessions(q: HistoryQuery & { tokenId: string }): Promise<{ sessions: Session[]; total: number; repos: string[] }>;
  readSession(threadId: string, tokenId: string): Promise<{ ok: true; session: Session } | { ok: false; error: Text }>;
  status(): Promise<StatusSource>;
  defaultModel(): Promise<string | null>;
};

/**
 * 本人のログインか OAuth なら通す。サービストークンなら API トークン（yon_）も確かめる。
 * 消したトークンも 401 にする（MCP の仕様は、無効なトークンに 401 を求める）
 */
export async function mcpCaller(req: Request, person: boolean, byToken: (req: Request) => Promise<Caller | Response>): Promise<Caller | Response> {
  if (person) return { id: PERSON, repo: null };
  const who = await byToken(req);
  if (!(who instanceof Response)) return who;
  const headers = new Headers(who.headers);
  headers.set("www-authenticate", mcpChallenge(new URL(req.url).origin));
  return new Response(who.body, { status: 401, headers });
}

const repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/repo").describe("GitHub repository as owner/repo");
const id = z.string().regex(/^r_[a-z0-9]{6,20}$/, "r_…").describe("Run id, such as r_abc123");
const threadId = z.string().regex(/^[A-Za-z0-9:._-]{1,200}$/, "thread id").describe("Session (T3 Code thread) id from list_sessions");
const ok = (value: object): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: { ...value } });

function server(backend: RunsBackend & MetaBackend, who: Caller, origin: string, lang: Lang) {
  const failed = (error: Text, run?: object): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify({ ...errorBody(error, lang), ...(run ? { run } : {}) }) }], isError: true });
  const s = new McpServer(
    { name: "action", version: "1.0.0" },
    { instructions: "The action app runs Claude Code in the owner's Cloudflare account. create_run sends a GitHub issue to it and returns at once. The run works for up to about 30 minutes and opens a pull request. Use get_run to see its state, pull request and error. list_sessions, get_session and get_status only read: past sessions, the container, and usage limits." },
  );
  s.registerTool(
    "create_run",
    {
      title: "Create a run",
      description: "Ask Claude Code to fix a GitHub issue and open a pull request. Give either url, or repo and issue. Returns immediately with a queued run.",
      inputSchema: z.object({
        url: z.string().optional().describe("Issue URL, https://github.com/owner/repo/issues/12"),
        repo: repo.optional(),
        issue: z.number().int().min(1).optional().describe("Issue number"),
        source: z.string().optional().describe("Short label to filter runs by later"),
        model: z.string().optional().describe("Claude model id. Leave out to use the owner's default"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const req = parseRunRequest(args, who.repo);
      if ("error" in req) return failed(req.error);
      if (req.pr !== undefined || req.task !== undefined) return failed(msg("mcp_issue_only"));
      const r = await backend.createRun(req, who.id, null);
      const run = r.run && publicRun(r.run, origin, lang);
      return r.error || !run ? failed(r.error ?? `status ${r.status}`, run) : ok({ run });
    },
  );
  s.registerTool(
    "list_runs",
    {
      title: "List runs",
      description: "List runs, newest first.",
      inputSchema: z.object({
        repo: repo.optional(),
        state: z.enum(STATES).optional(),
        source: z.string().optional().describe("Label given when the run was created"),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (q) => ok({ runs: (await backend.runs({ ...q, tokenId: who.id })).map((r) => publicRun(r, origin, lang)) }),
  );
  s.registerTool(
    "get_run",
    { title: "Get a run", description: "Read one run: state, pull request URL, thread URL and error.", inputSchema: z.object({ id }), annotations: { readOnlyHint: true, openWorldHint: false } },
    async (a) => {
      const r = await backend.run(a.id, who.id);
      return r.status === 200 ? ok({ run: publicRun(r.run, origin, lang) }) : failed(r.error);
    },
  );
  s.registerTool(
    "cancel_run",
    {
      title: "Cancel a run",
      description: "Stop a queued or running run. Its thread stays in T3 Code.",
      inputSchema: z.object({ id }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (a) => {
      const r = await backend.cancelRun(a.id, who.id);
      if (r.forbidden) return failed(r.error ?? msg("run_not_found"));
      const run = r.run && publicRun(r.run, origin, lang);
      return r.ok && run ? ok({ run }) : failed(r.error ?? msg("run_not_found"), run);
    },
  );
  s.registerTool(
    "list_sessions",
    {
      title: "List sessions",
      description:
        "List Claude Code sessions (T3 Code threads) started from the web UI or by runs, last active first. Metadata only: title, repo, branch, state, pull request, linked run, times (Unix ms). No conversation text. Works while the container is stopped.",
      inputSchema: z.object({
        repo: repo.optional(),
        state: z.enum(SESSION_STATES).optional().describe("running, waiting (for an answer), failed, open/merged/closed (pull request), idle (no pull request)"),
        q: z.string().max(200).optional().describe("Words in the title, branch or repo, or an issue or pull request number such as #12"),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (q) => {
      const h = await backend.listSessions({ repo: q.repo ?? null, state: q.state ?? null, q: q.q ?? null, limit: q.limit, tokenId: who.id });
      return ok({ sessions: h.sessions.map((x) => publicSession(x, origin, lang)), total: h.total, repos: h.repos });
    },
  );
  s.registerTool(
    "get_session",
    {
      title: "Get a session",
      description: "Read one session's metadata. When a run started it, also the run's state, model and turns sent by the run. Sessions started from the web UI have no model or turn count. No conversation text.",
      inputSchema: z.object({ threadId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (a) => {
      const x = await backend.readSession(a.threadId, who.id);
      if (!x.ok) return failed(x.error);
      const r = x.session.runId ? await backend.run(x.session.runId, who.id) : null;
      return ok({ session: publicSession(x.session, origin, lang), run: r?.status === 200 ? runMeta(r.run, lang) : null });
    },
  );
  s.registerTool(
    "get_status",
    {
      title: "Get container and limit status",
      description:
        "Read whether the container is running and when it will stop next (idle, max session or monthly limit; the idle time moves later while a turn or run is active, and a container started only by runs stops sooner after they end, 3 minutes by default), this month's container time, runs running and queued, how many separate containers are working on runs (runContainers, left out when none), until when Claude's usage limit holds runs back, and the default model. Times are Unix ms. Never starts the container.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const [st, model] = await Promise.all([backend.status(), backend.defaultModel()]);
      return ok(publicStatus(st, model));
    },
  );
  return s;
}

/** 1回の要求に1回答えて終わる。セッションも、開いたままの購読も持たない */
export async function serveMcp(req: Request, who: Caller, backend: RunsBackend & MetaBackend): Promise<Response> {
  const handler = createMcpHandler(() => server(backend, who, new URL(req.url).origin, pickLang(req.headers.get("accept-language"))), {
    maxSubscriptions: 0,
    maxRequestBodySize: 64 * 1024,
    onerror: (e) => console.warn(`mcp: ${e.message}`),
  });
  const res = await handler.fetch(req);
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store");
  return new Response(res.body, { status: res.status, headers });
}
