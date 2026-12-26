import { expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { root, sourceFiles } from "./files";

const calls: { id: string; options: unknown; argv: string[]; user?: string; env?: Record<string, string> }[] = [];
mock.module("void/sandbox", () => ({
  VoidPlatformSandbox: class {
    async beforeStart() {}
  },
  getSandbox: async (id: string, options: unknown) => ({
    running: async () => id === "b",
    files: { writeFile: async () => {} },
    run: async (argv: string[], o: { user?: string; env?: Record<string, string> }) => {
      calls.push({ id, options, argv, user: o.user, env: o.env });
      await Bun.sleep(id === "a" ? 5 : 1);
      return { exitCode: 0, stdout: new TextEncoder().encode(`${id}\n`).buffer, stderr: new ArrayBuffer(0) };
    },
  }),
}));
const { containerOf, MAIN_CONTAINER } = await import("../lib/container");
const { dropCaps } = await import("../lib/exec-caps");

test("コンテナの操作は、渡した id の1台だけに届く。同時に動かしても混ざらない", async () => {
  const [a, b] = [containerOf("a"), containerOf("b")];
  expect(await Promise.all([a.issueBearer(), b.issueBearer(), a.running(), b.running()])).toEqual(["a", "b", false, true]);
  expect(calls.map((c) => c.id).sort()).toEqual(["a", "b"]);
});
test("どの id でも、外への通信と止め忘れの保険の設定を渡す", async () => {
  calls.length = 0;
  for (const id of [MAIN_CONTAINER, "other"]) await containerOf(id).stopT3();
  expect(calls.map((c) => [c.id, c.options])).toEqual(["main", "other"].map((id) => [id, { enableInternet: true, inactivityTimeoutMs: 300_000 }]));
});
test("Void の sandbox.run() は exec の戻り値を放さない。放す版に上げたら、lib/container.ts の run() の時計を、コマンドが終わったら止める形に替える（#57）", () => {
  const client = readFileSync(join(root, "node_modules/void/dist/runtime/sandbox/index.mjs"), "utf8");
  expect(client.includes("run: async (argv, options) =>")).toBe(true);
  expect(client.includes("Symbol.dispose")).toBe(false);
});
test("main 以外の id でコンテナを開くのは、台帳が許した id を通す lib/units.ts の1か所だけ", () => {
  const uses = sourceFiles("lib", "routes", "middleware", "durable-objects").flatMap((f) => [...readFileSync(join(root, f), "utf8").matchAll(/(?<!function )\bcontainerOf\((.*?)\)/g)].map((m) => `${f}: ${m[1]}`));
  expect(uses.filter((u) => u.endsWith(": MAIN_CONTAINER")).sort()).toEqual(["durable-objects/workspace.ts: MAIN_CONTAINER", "routes/[...path].ts: MAIN_CONTAINER"]);
  const others = uses.filter((u) => !u.endsWith(": MAIN_CONTAINER"));
  expect(others.length).toBeLessThanOrEqual(1);
  expect(others.filter((u) => u !== "lib/units.ts: id")).toEqual([]);
});

/** 全部の関数を1回ずつ呼び、流れた命令を、関数の名前ごとに集める。t3 への fetch だけの関数は、命令を流さずに落ちる */
async function everyCall() {
  const found: Record<string, (typeof calls)[number][]> = {};
  for (const name of Object.keys(containerOf("a"))) {
    calls.length = 0;
    const call = (containerOf("a") as unknown as Record<string, (...a: unknown[]) => unknown>)[name];
    await (async () => call({ tokens: [], path: "p", base: "b", branch: "b", title: "t", model: "m", message: "m", key: "k" }, "x", "y"))().catch(() => {});
    if (calls.length) found[name] = [...calls];
  }
  return found;
}
const prefix = (hide?: "values" | "t3Token") => dropCaps([], hide).join("\0");
const tierOf = (c: (typeof calls)[number]) => {
  if (c.user === "root") return "root";
  const argv = c.argv.join("\0");
  return argv.startsWith(`${prefix()}\0`) ? "none" : argv.startsWith(`${prefix("values")}\0`) ? "values" : argv.startsWith(`${prefix("t3Token")}\0`) ? "t3Token" : "all 20";
};
test("Worker の命令は capability を外して流す。残すのは、ここに書いた関数だけ", async () => {
  const tiers = Object.entries(await everyCall()).map(([name, cs]) => [name, [...new Set(cs.map(tierOf))].join()] as const);
  expect(tiers.length).toBeGreaterThan(20);
  expect(Object.fromEntries(tiers.filter(([, t]) => t !== "none"))).toEqual({
    trustEgressCa: "root",
    applyMcp: "root",
    save: "values",
    saveClaudeConfig: "values",
    restore: "values",
    applyClaudeConfig: "values",
    applyGitHub: "values",
    putRepoEnv: "values",
    issueBearer: "t3Token",
    issueMcpToken: "t3Token",
  });
});
test("環境変数で値を渡すのに capability を全部外すのは、隠さなくてよい値だけ", async () => {
  const open = Object.entries(await everyCall()).flatMap(([name, cs]) => cs.filter((c) => c.env && tierOf(c) === "none").map((c) => `${name}: ${Object.keys(c.env!).join()}`));
  // startTask の値は repo のコードを動かす命令に渡すので、隠す capability を残せない（残すと、その命令が退避の鍵を渡す exec を読める）。
  // 値は repo の環境変数で、同じコンテナの会話はもとから読める（docs/03 の「Workerのコマンドからcapabilityを外す」）
  expect(open).toEqual(["startT3: ANTHROPIC_API_KEY,DISABLE_TELEMETRY,CLAUDE_CODE_DISABLE_ARTIFACT", "startTask: ACTION_TASK", "applyT3Defaults: ACTION_T3_DEFAULTS_SCRIPT", "readT3Providers: ACTION_T3_PROVIDERS_SCRIPT"]);
});
test("入口でない印 ACTION_ENTRANCE=0 は、main 以外の台の t3 にだけ渡す（#71）", async () => {
  const envOf = async (entrance: boolean) => {
    calls.length = 0;
    await containerOf("a").startT3(null, entrance);
    return calls.find((c) => c.argv.includes("/opt/agent-cloud/start-t3.sh"))?.env ?? {};
  };
  expect((await envOf(false)).ACTION_ENTRANCE).toBe("0");
  expect(Object.keys(await envOf(true))).not.toContain("ACTION_ENTRANCE");
});
test("コンテナの命令を流す口は、run() の1か所だけ", () => {
  const uses = sourceFiles("lib", "routes", "middleware", "durable-objects").flatMap((f) => [...readFileSync(join(root, f), "utf8").matchAll(/\b(?:sb|sandbox|openSandbox\(\)\))\.(?:run|exec)\(/g)].map((m) => `${f}: ${m[0]}`));
  expect(uses).toEqual(["lib/container.ts: sb.run("]);
});

/** Sandbox の Durable Object が start の前に intercept を登録するときに、Worker の入口へ渡す props */
async function interceptProps(name: string | undefined) {
  const { VoidPlatformSandbox } = await import("void/sandbox");
  const hosts: string[] = [];
  const props: unknown[] = [];
  const ctx = {
    id: { name },
    container: { interceptOutboundHttps: async (host: string) => void hosts.push(host) },
    exports: { default: (o: { props: unknown }) => (props.push(o.props), {}) },
  };
  const logged = spyOn(console, "log").mockImplementation(() => {});
  try {
    await (VoidPlatformSandbox.prototype as unknown as { beforeStart(this: unknown): Promise<void> }).beforeStart.call({ ctx });
    expect(logged.mock.calls).toEqual([[JSON.stringify({ egress: "intercept", container: name ?? null })]]);
  } finally {
    logged.mockRestore();
  }
  expect(hosts.length).toBeGreaterThan(0);
  expect(props.length).toBe(1);
  return props[0];
}

test("外向きの要求の入口に、Sandbox の名前（コンテナの id）を渡す。2台からの要求を見分けられる", async () => {
  const { egressFrom } = await import("../lib/egress");
  const [main, unit] = [await interceptProps("main"), await interceptProps("b1")];
  expect(main).not.toEqual(unit);
  expect(egressFrom(main)).toEqual({ container: "main" });
  expect(egressFrom(unit)).toEqual({ container: "b1" });
  expect(egressFrom(await interceptProps(undefined))).toEqual({ container: null });
});
