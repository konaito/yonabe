import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { namesOf, parseSettings, voidConfig } from "../lib/settings";
import { sourceFiles } from "./files";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const access = { teamDomain: "https://example.cloudflareaccess.com", aud: "0".repeat(64) };

test("コンテナの sandbox-shim の版が @cloudflare/sandbox と同じ", () => {
  const sdk = JSON.parse(read("node_modules/@cloudflare/sandbox/package.json")).version;
  expect(read("container/Dockerfile")).toContain(`cloudflare/sandbox:${sdk} `);
});
test("t3 の画面のファイルは、一覧と照らした後に、t3 を焼く RUN の中で消す", () => {
  const bake = read("container/Dockerfile").replaceAll("\\\n", "").split("\n").find((l) => l.startsWith("RUN t3 --version"));
  const steps = ["t3-client-check.mjs", "! -name index.html", "-delete", "libggml-vulkan.so"].map((s) => bake!.indexOf(s));
  expect(steps).not.toContain(-1);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
});
test("Access の値がそろうまでは、公開先を1つも持たない", () => {
  for (const s of [{ name: "yonabe" }, { name: "yonabe", domain: "yonabe.example.com" }]) {
    const c = voidConfig(s);
    expect(c.cloudflare?.workers_dev).toBe(false);
    expect(c.cloudflare?.preview_urls).toBe(false);
    expect(c.cloudflare?.routes).toBeUndefined();
    expect(c.worker?.vars?.CF_ACCESS_AUD).toBe("");
  }
});
test("公開先は workers.dev か独自ドメインのどちらか1つで、プレビューの URL は出さない", () => {
  const dev = voidConfig({ name: "yonabe", access }).cloudflare;
  expect([dev?.workers_dev, dev?.preview_urls, dev?.routes]).toEqual([true, false, undefined]);
  const own = voidConfig({ name: "yonabe", domain: "yonabe.example.com", access }).cloudflare;
  expect([own?.workers_dev, own?.preview_urls, own?.routes]).toEqual([false, false, [{ pattern: "yonabe.example.com", custom_domain: true }]]);
});
test("名前は Worker の名前から決まり、Void の既定のコンテナの名前を使わない", () => {
  expect(namesOf({ name: "yonabe" })).toEqual({ worker: "yonabe", bucket: "yonabe-storage", container: "yonabe", sandboxClass: "YonabeSandbox" });
  expect(namesOf({ name: "a", names: { bucket: "b", container: "c", sandboxClass: "D" } })).toEqual({ worker: "a", bucket: "b", container: "c", sandboxClass: "D" });
});
test("おかしな設定は、既定に戻さずに止める", () => {
  expect(parseSettings(JSON.parse(read("yonabe.config.example.json"))).name).toBe("yonabe");
  for (const bad of [null, [], {}, { name: "Bad Name" }, { name: "a", acount: 1 }, { name: "a", domain: "a.example.workers.dev" }, { name: "a", domain: "https://a.example.com" }, { name: "a", access: { teamDomain: "example", aud: access.aud } }, { name: "a", access: { ...access, aud: "" } }, { name: "a", limits: { monthlyHours: 0 } }, { name: "a", limits: { hours: 1 } }, { name: "a", instanceType: "huge" }, { name: "a", disabled: "yes" }, { name: "a", access: { ...access, runsAud: "x" } }, { name: "a", access: { ...access, runsAud: access.aud } }, { name: "a", access: { ...access, other: 1 } }, { name: "a", limits: { parallelRuns: 1.5 } }, { name: "a", limits: { parallelRuns: 9 } }, { name: "a", limits: { runMinutes: 0 } }])
    expect(() => parseSettings(bad)).toThrow();
});
// 変えると、今までに保存した鍵と退避を戻せなくなる。名前を変える作業で一緒に変えないよう、ここで固定する
test("保存したものが頼っている名前は変えない", () => {
  expect(read("lib/crypto.ts")).toContain("info: enc.encode(`agent-cloud/${purpose}`)");
  expect(read("lib/transcript.ts")).toContain('const PREFIX = "transcripts/"');
  expect(read("lib/transcript.ts")).toContain('b.AGENT_CLOUD_SECRET, "transcript-key"');
  expect(read("env.ts")).toContain("AGENT_CLOUD_SECRET: string()");
  expect(read("container/state.mjs")).toContain('const LIVE_DB = ".agent-cloud-live.sqlite"');
  expect(read("durable-objects/workspace.ts")).toContain('defineDurableObject({ name: "workspace"');
  expect(read("durable-objects/workspace.ts")).toContain('Workspace.get("main")');
  expect(read("lib/container.ts")).toContain('export const MAIN_CONTAINER = "main"');
});
test("/api/runs の Access アプリの AUD と、run の上限を Worker に渡す", () => {
  const vars = voidConfig({ name: "yonabe", access: { ...access, runsAud: "1".repeat(64) }, limits: { parallelRuns: 3, runMinutes: 20 } }).worker?.vars;
  expect([vars?.CF_ACCESS_RUNS_AUD, vars?.MAX_PARALLEL_RUNS, vars?.MAX_RUN_MINUTES]).toEqual(["1".repeat(64), "3", "20"]);
  expect(voidConfig({ name: "yonabe", access }).worker?.vars?.CF_ACCESS_RUNS_AUD).toBe("");
});
test("/api/mcp の Access アプリの AUD を Worker に渡し、ほかのアプリと同じ値は断る", () => {
  expect(voidConfig({ name: "yonabe", access: { ...access, mcpAud: "3".repeat(64) } }).worker?.vars?.CF_ACCESS_MCP_AUD).toBe("3".repeat(64));
  expect(voidConfig({ name: "yonabe", access }).worker?.vars?.CF_ACCESS_MCP_AUD).toBe("");
  for (const mcpAud of ["x", access.aud, "1".repeat(64)]) expect(() => parseSettings({ name: "yonabe", access: { ...access, runsAud: "1".repeat(64), mcpAud } })).toThrow("access.mcpAud");
});
// 呼ぶ側の名前や前提は README の例にだけ置く
test("コード、設定、テスト、画面に、特定の呼び出し元の名前を入れない", () => {
  const files = sourceFiles("lib", "routes", "durable-objects", "middleware", "container", "scripts", "test", "void.config.ts").filter((f) => !f.endsWith("config.test.ts"));
  expect(files.length).toBeGreaterThan(20);
  for (const f of files) expect(`${f}: ${/observation/i.test(read(f)) ? "contains" : "ok"}`).toBe(`${f}: ok`);
});
test("同時に動かすコンテナの数は、設定ファイルの limits.containers から Worker に渡す。既定は2", () => {
  expect(voidConfig({ name: "yonabe", access }).worker?.vars?.MAX_CONTAINERS).toBe("2");
  expect(voidConfig(parseSettings({ name: "yonabe", access, limits: { containers: 3 } })).worker?.vars?.MAX_CONTAINERS).toBe("3");
  for (const containers of [0, -1, 1.5, 2.5]) expect(() => parseSettings({ name: "yonabe", limits: { containers } })).toThrow("limits.containers");
});
test("limits.containers の1は、理由と直し方を出して断る（#96）", () => {
  const refuse = () => parseSettings({ name: "yonabe", limits: { containers: 1 } });
  expect(refuse).toThrow("limits.containers must be an integer of 2 or more");
  expect(refuse).toThrow("container of its own");
  expect(refuse).toThrow("Remove limits.containers to use the default (2)");
  expect(refuse).toThrow("limits.monthlyHours");
});
