import { afterEach, expect, setSystemTime, test } from "bun:test";
import { msg } from "../../lib/messages";
import { monthOf } from "../../lib/limits";
import { call, keys, put } from "./world";

const now = Date.UTC(2026, 11, 16, 3);
const clear = (key: string) => put(key, undefined);
let issue = 100;
const post = () => call("POST", "/api/runs", { repo: "octo/app", issue: ++issue });
const ended = (id: string) => put(`run:${id}`, { id, repo: "octo/app", issue: 1, title: "t", source: null, model: null, state: "failed", createdAt: 1, updatedAt: 1, branch: "b", base: "main", threadId: "mcp:old", turns: 1, answered: 0, nudged: 0, retries: 0, tokenId: "t_1" });

afterEach(() => {
  for (const k of ["claudeHold", "usage", "runActive"]) clear(k);
  setSystemTime();
});

test("Claude の利用上限で断る429には、受け付けを再開するまでの秒数を切り上げて付ける", async () => {
  setSystemTime(now);
  ended("r_held00001");
  for (const [ms, seconds] of [[90_000, "90"], [90_001, "91"], [1, "1"]] as const) {
    put("claudeHold", { until: now + ms, message: msg("unknown_reason") });
    for (const r of [await post(), await call("POST", "/api/runs/r_held00001/messages", { text: "SQLite にして" })]) {
      expect([r.status, r.retryAfter]).toEqual([429, seconds]);
      expect(Object.keys(r.body)).toEqual(["error", "code"]);
      expect(r.body.code).toBe("claude_limit_hold");
    }
  }
  put("claudeHold", { until: now, message: msg("unknown_reason") });
  expect(await post()).toMatchObject({ status: 202, retryAfter: null });
});

test("月の上限と、順番待ちがいっぱいの429には付けない。Claude の利用上限より先に月の上限で断るときも同じ", async () => {
  setSystemTime(now);
  const first = await post();
  put("runActive", Array(20).fill(first.body.run.id));
  expect(await post()).toMatchObject({ status: 429, retryAfter: null, body: { code: "queue_full" } });
  clear("runActive");
  put("usage", { month: monthOf(now), ms: 1e12 });
  put("claudeHold", { until: now + 90_000, message: msg("unknown_reason") });
  expect(await post()).toMatchObject({ status: 429, retryAfter: null, body: { code: "month_limit" } });
});
