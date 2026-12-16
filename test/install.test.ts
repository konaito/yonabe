import { expect, test } from "bun:test";
import { flags, imageTagsIn, parseCf, retryReason, withAccess } from "../scripts/install-lib";
import { parseSettings } from "../lib/settings";

test("cf の出力から JSON だけを読む", () => {
  expect(parseCf('result_info: {"count":1}\n[\n  {"id": "a"}\n]\n')).toEqual([{ id: "a" }]);
  expect(parseCf("")).toBeNull();
  expect(() => parseCf("oops")).toThrow();
});
test("自分のデプロイが置いたイメージのタグを、折り返しと色があっても拾う", () => {
  const id = ["3922e437", "3dbe", "48c8", "bf10", "9c70deed79f7"].join("-");
  expect(imageTagsIn(`#17 naming to docker.io/library/void-sandbox-build:${id} done\n\x1b[90m◇\x1b[39m void-sandbox-build:${id}`)).toEqual([id]);
  expect(imageTagsIn("docker.io/cloudflare/sandbox:1.0.3")).toEqual([]);
});
test("やり直すのは、待てば通る失敗だけ", () => {
  const probes = '\n  Readiness probes to https://yonabe.example.com/__void/ready\n    21. Request failed: "fetch failed"';
  expect(retryReason(`deploy: the first Worker deployment did\n  not pass /__void/ready.${probes}`)).toBe("address");
  expect(retryReason(`the atomic Worker deployment is live, but /__void/ready could not be \n  verified.${probes}`)).toBe("address");
  // 届いたのに断られたときは、待っても通らない
  expect(retryReason("did not pass /__void/ready. 1. HTTP 403")).toBeNull();
  expect(retryReason("the active Worker Version is not the\n latest upload")).toBe("stale");
  for (const t of ["Authentication error [code: 10000]", "Dockerfile:12 failed", "R2 bucket x is unavailable", ""]) expect(retryReason(t)).toBeNull();
});
test("知らない引数と、値の無い引数を断る", () => {
  const known = { value: ["--name"], bool: ["--yes"] };
  expect(flags(["--name=a", "--yes"], known).value["--name"]).toBe("a");
  for (const bad of [["--nmae", "a"], ["--name"], ["--name", "--yes"], ["a"]]) expect(() => flags(bad, known)).toThrow();
});

test("setup を流し直しても、導入した人が書いた access.runsAud を消さない", () => {
  const s = parseSettings({ name: "yonabe", access: { teamDomain: "https://example.cloudflareaccess.com", aud: "0".repeat(64), runsAud: "1".repeat(64) } });
  expect(withAccess(s, "https://example.cloudflareaccess.com", "2".repeat(64)).access).toEqual({ teamDomain: "https://example.cloudflareaccess.com", aud: "2".repeat(64), runsAud: "1".repeat(64) });
  expect(withAccess(parseSettings({ name: "yonabe" }), "https://example.cloudflareaccess.com", "2".repeat(64)).access).toEqual({ teamDomain: "https://example.cloudflareaccess.com", aud: "2".repeat(64) });
});
