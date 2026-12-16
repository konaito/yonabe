// /api/mcp: run API を MCP（Streamable HTTP）の道具として出す。認証は docs/06-mcp.md、道具は lib/mcp.ts
import { defineHandler } from "void";
import { workspace } from "../../durable-objects/workspace";
import { mcpCaller, serveMcp } from "../../lib/mcp";
import { caller } from "../../lib/runs-auth";

const mcp = defineHandler(async (c) => {
  const who = await mcpCaller(c.req.raw, c.get("person"), caller);
  return who instanceof Response ? who : serveMcp(c.req.raw, who, workspace());
});

export const GET = mcp;
export const POST = mcp;
export const DELETE = mcp;
