// 製品の名前が Yonabe だったときの名前を、外すと決めるまで受ける（#113）。古い名前を照らす試験は、このファイルと test/isolated/legacy-names-flow.ts にだけ置く
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markerIn } from "../client/chat.js";
import { legacyCallbackUrl, legacyRoute, newOrLegacy, renamedPath, sandboxClassToKeep, tasksFileOrLegacy } from "../lib/legacy-names";
import { render } from "../lib/messages";
import { checkName } from "../lib/repo-env";
import { parseRunRequest } from "../lib/runs";
import legacyGate from "../middleware/03.legacy-names";
import { configCopy, stateDir } from "../scripts/install-lib";
import { scan } from "../scripts/private-values";
import { gitFiles, root } from "./files";

const ORIGIN = "https://app.example.com";
const read = (p: string) => readFileSync(join(root, p), "utf8");
const req = (path: string, method = "GET") => new Request(`${ORIGIN}${path}`, { method });

test("古い道は、新しい道の同じ場所に当たる。似た名前の道は古い道でない", () => {
  expect(renamedPath("/yonabe")).toBe("/action");
  expect(renamedPath("/yonabe/api/status")).toBe("/action/api/status");
  expect(renamedPath("/yonabe/links/l_abc")).toBe("/action/links/l_abc");
  for (const p of ["/", "/action", "/action/api/status", "/yonabex", "/yonabe-env", "/x/yonabe", "/api/runs"]) expect([p, renamedPath(p)]).toEqual([p, null]);
});

test("古い道の画面を開く GET だけ、住所ごと新しい道へ移す。fetch、POST、OAuth の戻りは、同じ要求のまま新しい道に渡す", () => {
  expect(legacyRoute(req("/yonabe"))).toEqual({ to: "/action", move: true });
  expect(legacyRoute(req("/yonabe?lang=ja"))).toEqual({ to: "/action?lang=ja", move: true });
  expect(legacyRoute(req("/yonabe/links/l_abc"))).toEqual({ to: "/action/links/l_abc", move: true });
  expect(legacyRoute(req("/yonabe/links/l_abc", "POST"))).toEqual({ to: "/action/links/l_abc", move: false });
  expect(legacyRoute(req("/yonabe/api/status"))).toEqual({ to: "/action/api/status", move: false });
  expect(legacyRoute(req("/yonabe/api/start", "POST"))).toEqual({ to: "/action/api/start", move: false });
  expect(legacyRoute(req("/yonabe/chat.js?v=ja-1"))).toEqual({ to: "/action/chat.js", move: false });
  expect(legacyRoute(req("/yonabe/oauth/callback?state=s&code=c"))).toEqual({ to: "/action/oauth/callback", move: false });
  for (const p of ["/action", "/action/api/status", "/threads/x", "/"]) expect(legacyRoute(req(p))).toBeNull();
});

test("middleware は、古い道を1回だけ受け、新しい道と、渡し直した後の要求には触らない", async () => {
  const seen: string[] = [];
  const through = async (r: Request, rewritten = false) => {
    const c = {
      req: { raw: r },
      isRewritten: () => rewritten,
      redirect: (to: string, status: number) => void seen.push(`redirect ${status} ${to}`),
      rewrite: (to: string) => void seen.push(`rewrite ${to}`),
    };
    await (legacyGate as unknown as (c: unknown, next: () => Promise<void>) => Promise<unknown>)(c, async () => void seen.push(`next ${new URL(r.url).pathname}`));
  };
  await through(req("/yonabe"));
  await through(req("/yonabe/api/stop", "POST"));
  await through(req("/action/api/stop", "POST"));
  await through(req("/yonabe/api/stop", "POST"), true);
  expect(seen).toEqual(["redirect 302 /action", "rewrite /action/api/stop", "next /action/api/stop", "next /yonabe/api/stop"]);
});

test("Access の検査と別のサイトからの要求の検査の後ろで、古い道を受ける", () => {
  const order = ["00.egress.ts", "01.access.ts", "02.service-worker.ts", "03.legacy-names.ts"];
  const files = Bun.spawnSync(["ls", join(root, "middleware")]).stdout.toString().trim().split("\n");
  expect(files).toEqual(order);
});

test("古い戻り先で始めた同意は、古い戻り先のまま終える。新しい戻り先と、渡し直していない要求は null", () => {
  expect(legacyCallbackUrl(new URL(`${ORIGIN}/yonabe/oauth/callback?state=s&code=c`))).toBe(`${ORIGIN}/yonabe/oauth/callback`);
  expect(legacyCallbackUrl(new URL(`${ORIGIN}/action/oauth/callback?state=s`))).toBeNull();
  expect(legacyCallbackUrl(new URL(`${ORIGIN}/yonabe/api/mcp/connect`))).toBeNull();
  expect(legacyCallbackUrl(null)).toBeNull();
  expect(read("routes/action/oauth/callback.ts")).toContain("redirectUri: legacyCallbackUrl(c.originalUrl()) ?? callbackUrl(c.req.url)");
});

test("新しい名前の物があればそれを、無くて古い名前の物があれば古い方を、どちらも無ければ新しい名前を使う", () => {
  const pick = (has: string[]) => newOrLegacy("new", "old", (x) => has.includes(x));
  expect([pick(["new", "old"]), pick(["new"]), pick(["old"]), pick([])]).toEqual(["new", "new", "old", "new"]);
});

test("決まった命令のファイルは、新しい道に無いときだけ古い道を読む。読めないときは古い道へ落とさない", async () => {
  const from = (files: Record<string, string>) => {
    const asked: string[] = [];
    return { asked, read: async (path: string) => (asked.push(path), files[path] ?? null) };
  };
  const both = from({ ".action/tasks.json": "new", ".yonabe/tasks.json": "old" });
  expect(await tasksFileOrLegacy(".action/tasks.json", both.read)).toEqual({ file: ".action/tasks.json", text: "new" });
  expect(both.asked).toEqual([".action/tasks.json"]);
  const old = from({ ".yonabe/tasks.json": "old" });
  expect(await tasksFileOrLegacy(".action/tasks.json", old.read)).toEqual({ file: ".yonabe/tasks.json", text: "old" });
  expect(old.asked).toEqual([".action/tasks.json", ".yonabe/tasks.json"]);
  expect(await tasksFileOrLegacy(".action/tasks.json", from({}).read)).toEqual({ file: ".action/tasks.json", text: null });
  const asked: string[] = [];
  const broken = async (path: string): Promise<string | null> => {
    asked.push(path);
    throw new Error("unreadable");
  };
  await expect(tasksFileOrLegacy(".action/tasks.json", broken)).rejects.toThrow("unreadable");
  expect(asked).toEqual([".action/tasks.json"]);
});

test("名前の形が違う task の断りには、新しい道を書く", () => {
  const r = parseRunRequest({ repo: "octo/app", task: "Bad Name" }, null);
  expect("error" in r && render(r.error, "en")).toBe("octo/app: .action/tasks.json has no task named Bad Name");
});

test("決まった命令の run は、古い道にだけファイルがある repo でも受ける（test/isolated/legacy-names-flow.ts）", async () => {
  const p = Bun.spawn([process.execPath, "test", "./test/isolated/legacy-names-flow.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${out}\n${err}`).toBe(0);
}, 60_000);

test("環境変数の名前は、新しい接頭辞も古い接頭辞も予約のままにする", () => {
  for (const name of ["ACTION_TASK", "action_x", "YONABE_TASK", "yonabe_x"]) expect([name, checkName(name)?.code]).toEqual([name, "env_name_reserved"]);
  expect(checkName("ACTIONS_TOKEN")).toBeNull();
});

test("会話の目印は、新しい道の形も、移す前の道の形も読む", () => {
  expect(markerIn("[Project changed to octo/app](/action/links/l_new1)")).toEqual({ repo: "octo/app", id: "l_new1" });
  expect(markerIn("[Project changed to octo/app](/yonabe/links/l_old1)")).toEqual({ repo: "octo/app", id: "l_old1" });
  expect(markerIn("[Project changed to octo/app](/other/links/l_x)")).toBeNull();
  expect(read("client/chat.js")).toContain(`bubble?.querySelector(MARKER_LINK)`);
});

test("setup の控えは、古い置き場しか無ければそこを使い続け、新しい置き場があればそちらを使う", () => {
  const home = mkdtempSync(join(tmpdir(), "names-home-"));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  try {
    expect(stateDir("fresh")).toBe(join(home, "action", "fresh"));
    mkdirSync(join(home, "yonabe", "old"), { recursive: true });
    expect(stateDir("old")).toBe(join(home, "yonabe", "old"));
    mkdirSync(join(home, "action", "old"), { recursive: true });
    expect(stateDir("old")).toBe(join(home, "action", "old"));
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
});

test("控えの中の設定の写しは、前の版の setup が置いた名前でも読む", () => {
  const dir = mkdtempSync(join(tmpdir(), "names-copy-"));
  expect(configCopy(dir)).toBe(join(dir, "action.config.json"));
  writeFileSync(join(dir, "yonabe.config.json"), "{}");
  expect(configCopy(dir)).toBe(join(dir, "yonabe.config.json"));
  writeFileSync(join(dir, "action.config.json"), "{}");
  expect(configCopy(dir)).toBe(join(dir, "action.config.json"));
});

test("台本が読む設定ファイルも、新しい名前を先に見て、無ければ古い名前を見る", () => {
  const dir = mkdtempSync(join(tmpdir(), "names-config-"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts", "config.sh"), read("scripts/config.sh"));
  const picked = () => {
    const p = Bun.spawnSync(["bash", "-c", '. scripts/config.sh; printf %s "${_y##*/}"'], { cwd: dir, env: { PATH: process.env.PATH ?? "", AC_URL: "http://localhost:1" } });
    return [p.exitCode, p.stdout.toString()];
  };
  expect(picked()).toEqual([0, "action.config.json"]);
  writeFileSync(join(dir, "yonabe.config.json"), JSON.stringify({ name: "old" }));
  expect(picked()).toEqual([0, "yonabe.config.json"]);
  writeFileSync(join(dir, "action.config.json"), JSON.stringify({ name: "new" }));
  expect(picked()).toEqual([0, "action.config.json"]);
});

test("setup は Durable Object のクラス名を設定に書く。Worker がもうあって名前の無い導入には、前の既定を書く", () => {
  expect(sandboxClassToKeep("Mine", true, "Fresh")).toBe("Mine");
  expect(sandboxClassToKeep("Mine", false, "Fresh")).toBe("Mine");
  expect(sandboxClassToKeep(undefined, true, "Fresh")).toBe("YonabeSandbox");
  expect(sandboxClassToKeep(undefined, false, "Fresh")).toBe("Fresh");
  expect(read("scripts/setup.ts")).toContain("sandboxClass: sandboxClassToKeep(given.names?.sandboxClass, Boolean(worker), namesOf(given).sandboxClass)");
});

test("gitignore は、設定ファイルの新しい名前も古い名前も無視する", () => {
  const lines = read(".gitignore").split("\n");
  expect(lines).toContain("action.config.json");
  expect(lines).toContain("yonabe.config.json");
});

test("個人の値の検査は、clone の URL の repo の名前を、改名の前の形でも後の形でも通す", () => {
  const dir = mkdtempSync(join(tmpdir(), "names-kept-"));
  const kept: [string, string][] = [["README.md", "git clone https://github.com/{name}/{repo}.git"]];
  const found = (line: string) => (writeFileSync(join(dir, "README.md"), `${line}\n`), scan(dir, ["README.md"], ["someone"], kept));
  expect(found("git clone https://github.com/someone/yonabe.git")).toEqual([]);
  expect(found("git clone https://github.com/someone/action.git")).toEqual([]);
  expect(found("git clone https://github.com/someone/other.git")).toEqual(["README.md:1 .private-values の 1 番目", "README.md 名前を残すと決めた行が無い: git clone https://github.com/{name}/{repo}.git"]);
});

// ---- 古い名前を置いてよい場所の一覧。ここに無い場所に古い名前が残っていれば、下の試験が落ちる。受ける口を外すときは、この一覧も消す
const WHOLE_FILES = ["lib/legacy-names.ts", "test/legacy-names.test.ts", "test/isolated/legacy-names-flow.ts", "test/fixtures/one-container.json"];
const CLONE = [/^git clone https:\/\/github\.com\/[\w-]+\/yonabe\.git$/, /^cd yonabe$/];
const KEPT_LINES: Record<string, RegExp[]> = {
  ".gitignore": [/^yonabe\.config\.json$/],
  "CLAUDE.md": [/^- `lib\/legacy-names\.ts`は、/],
  "README.md": CLONE,
  "README.ja.md": CLONE,
  "client/chat.js": [/^\/\/ 製品の名前が Yonabe だったときに始めた会話/, /^const MARKER = /, /^const MARKER_LINK = /],
  "container/action-env.sh": [/^RESERVED_PREFIX="/],
  "docs/07-mcp-gateway.md": [/持ち主の環境で確かめた（2026-12-17）/],
  "scripts/config.sh": [/^# 製品の名前が Yonabe だったときの設定ファイル/, /^\[ -f "\$_y" \] \|\| \[ ! -f "\$_r\/yonabe\.config\.json" \]/],
  "scripts/private-values.ts": [/^const REPO = /],
  "scripts/startup-stages.sh": [/\/tmp\/yonabe-docker\.lock/],
};
const KEPT_SECTIONS: Record<string, string> = { "README.md": "### Updating from Yonabe", "README.ja.md": "### Yonabeからの更新" };
const OLD_NAME = /yonabe/i;

/** 見出しから次の見出しの手前までの行の番号 */
function sectionLines(lines: string[], heading: string | undefined): Set<number> {
  const from = heading === undefined ? -1 : lines.indexOf(heading);
  if (from < 0) return new Set();
  const next = lines.findIndex((l, i) => i > from && l.startsWith("#"));
  return new Set(lines.map((_, i) => i).slice(from, next < 0 ? lines.length : next));
}

function strayOldNames(dir: string, files: string[]): string[] {
  const stray: string[] = [];
  for (const f of files) {
    if (OLD_NAME.test(f)) stray.push(`${f} (the path)`);
    if (WHOLE_FILES.includes(f)) continue;
    const lines = readFileSync(join(dir, f), "utf8").split("\n");
    const section = sectionLines(lines, KEPT_SECTIONS[f]);
    const kept = KEPT_LINES[f] ?? [];
    const used = new Set<RegExp>();
    lines.forEach((line, i) => {
      if (!OLD_NAME.test(line) || section.has(i)) return;
      const by = kept.find((k) => k.test(line));
      if (by) used.add(by);
      else stray.push(`${f}:${i + 1}`);
    });
    for (const k of kept) if (!used.has(k)) stray.push(`${f} no line for ${k}`);
    if (KEPT_SECTIONS[f] !== undefined && !section.size) stray.push(`${f} no section ${KEPT_SECTIONS[f]}`);
  }
  return stray;
}

test("古い名前は、一覧にある場所にだけ残っている", () => {
  const all = gitFiles();
  if (!all) return;
  expect(all.length).toBeGreaterThan(200);
  expect(strayOldNames(root, all)).toEqual([]);
  for (const f of [...WHOLE_FILES, ...Object.keys(KEPT_LINES)]) expect(all).toContain(f);
});

test("古い名前の検査は、一覧に無い場所の名前と、一覧にあるのに無くなった行を知らせる", () => {
  const dir = mkdtempSync(join(tmpdir(), "names-stray-"));
  const put = (files: Record<string, string>) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
    return strayOldNames(dir, Object.keys(files));
  };
  expect(put({ ".gitignore": "node_modules\nyonabe.config.json\n" })).toEqual([]);
  expect(put({ ".gitignore": "yonabe.config.json\nYonabe.log\n" })).toEqual([".gitignore:2"]);
  expect(put({ ".gitignore": "node_modules\n" })).toEqual([".gitignore no line for /^yonabe\\.config\\.json$/"]);
  expect(put({ "notes.md": "ok\nthe YONABE_TASK variable\n" })).toEqual(["notes.md:2"]);
  expect(put({ "yonabe.md": "ok\n" })).toEqual(["yonabe.md (the path)"]);
  const readme = "# x\ngit clone https://github.com/someone/yonabe.git\ncd yonabe\n### Updating from Yonabe\nold `/yonabe`\n## Remove\n";
  expect(put({ "README.md": readme })).toEqual([]);
  expect(put({ "README.md": `${readme}Yonabe\n` })).toEqual(["README.md:7"]);
  expect(put({ "README.md": readme.replace("### Updating from Yonabe\nold `/yonabe`\n", "") })).toEqual(["README.md no section ### Updating from Yonabe"]);
});
