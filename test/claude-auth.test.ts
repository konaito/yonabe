import { expect, test } from "bun:test";
import { checkClaudeAuth, parseClaudeAuth } from "../lib/claude-auth";

const tail = "A".repeat(40);
test("API キーと setup-token を見分ける", () => {
  expect(parseClaudeAuth(` sk-ant-api03-${tail}\n`)).toEqual({ kind: "api-key", value: `sk-ant-api03-${tail}` });
  expect(parseClaudeAuth(`sk-ant-usr-${tail}`)).toEqual({ kind: "api-key", value: `sk-ant-usr-${tail}` });
  expect(parseClaudeAuth(`sk-ant-oat01-${tail}`)).toEqual({ kind: "setup-token", value: `sk-ant-oat01-${tail}` });
});
test("端末で折り返して写したトークンをつなぐ", () => {
  expect(parseClaudeAuth(`sk-ant-oat01-${tail}\n  ${tail}`)).toEqual({ kind: "setup-token", value: `sk-ant-oat01-${tail}${tail}` });
});
test("それ以外を断り、エラーに値を入れない", () => {
  for (const bad of [`sk-ant-sid01-${tail}`, `sk-ant-ort01-${tail}`, `sk-ant-adm01-${tail}`, `sk-${tail}`, "", null, 1, "sk-ant-oat01-short"]) {
    const r = parseClaudeAuth(bad);
    expect("error" in r).toBe(true);
    expect(JSON.stringify(r)).not.toContain(tail);
  }
});
test("API キーは、通ったと確かめられたときだけ ok", async () => {
  const key = { kind: "api-key", value: "k" } as const;
  const f = (status: number) => (async () => new Response("{}", { status })) as unknown as typeof fetch;
  expect((await checkClaudeAuth(key, f(200))).ok).toBe(true);
  for (const s of [401, 403, 429, 500, 529]) expect((await checkClaudeAuth(key, f(s))).ok).toBe(false);
  const down = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
  expect((await checkClaudeAuth(key, down)).ok).toBe(false);
});
test("setup-token は外へ送らない", async () => {
  let called = 0;
  const f = (async () => { called++; return new Response("{}"); }) as unknown as typeof fetch;
  expect((await checkClaudeAuth({ kind: "setup-token", value: "t" }, f)).ok).toBe(true);
  expect(called).toBe(0);
});
