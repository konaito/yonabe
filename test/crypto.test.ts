import { expect, test } from "bun:test";
import { open, seal, toB64 } from "../lib/crypto";

const secret = toB64(crypto.getRandomValues(new Uint8Array(32)));
test("包んで戻せる。用途か鍵が違えば戻せない", async () => {
  const box = await seal("sk-ant-api03-値", secret, "anthropic-api-key");
  expect(box).not.toContain("sk-ant");
  expect(await open(box, secret, "anthropic-api-key")).toBe("sk-ant-api03-値");
  expect(open(box, secret, "t3-bearer")).rejects.toThrow();
  expect(open(box, toB64(new Uint8Array(32)), "anthropic-api-key")).rejects.toThrow();
});
