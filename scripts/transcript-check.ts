// 会話の中身の写し（#94、docs/05）を、本物の t3、Claude Code、Codex と、偽のモデルで通して確かめる。Cloudflare、Anthropic、OpenAI には触らない。
// lib/container.ts と lib/transcript.ts の本物の関数を手元の Docker に向け、R2 だけを手元の Map に替える。コンテナを消した後に readTranscript で読む
//   bun scripts/transcript-check.ts [イメージ]
import { readFileSync } from "node:fs";
import { toB64 } from "../lib/crypto";
import { copyMoved, readTranscript, type CopyState, type Transcript } from "../lib/transcript";

const IMAGE = process.argv[2] ?? "action:dev";
const C = `action-transcript-${process.pid}`;
const shape = readFileSync(new URL("prod-shape.sh", import.meta.url), "utf8");
const caps = shape.match(/^PROD_CAPS=(.+)$/m)![1].split(",");
const plus = caps.map((c) => `+${c}`).join(",");

async function docker(args: string[]) {
  const p = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).arrayBuffer(), p.exited]);
  return { stdout, stderr, exitCode };
}
async function must(args: string[]) {
  const r = await docker(args);
  if (r.exitCode !== 0) throw new Error(`docker ${args[0]} (exit ${r.exitCode}): ${new TextDecoder().decode(r.stderr).slice(-600)}`);
  return new TextDecoder().decode(r.stdout).trim();
}
/** Worker の exec と同じ、20個の capability を持った node */
const asNode = (argv: string[], env: Record<string, string> = {}) => [
  ...["exec", "-u", "root", "-w", "/home/node", ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), C],
  ...["setpriv", "--reuid=node", "--regid=node", "--init-groups", `--inh-caps=${plus}`, `--ambient-caps=${plus}`, "env", "HOME=/home/node", ...argv],
];
let base = "";
Bun.plugin({
  name: "void-sandbox-on-docker",
  setup(build) {
    build.module("cloudflare:workers", () => ({ loader: "object", exports: { WorkerEntrypoint: class {}, DurableObject: class {}, RpcTarget: class {} } }));
    build.module("void/sandbox", () => ({
      loader: "object",
      exports: {
        VoidPlatformSandbox: class {},
        getSandbox: async () => ({
          run: (argv: string[], o: { env?: Record<string, string> }) => docker(asNode(argv, o.env)),
          fetch: (_port: number, req: Request) => fetch(base + new URL(req.url).pathname, { headers: req.headers }),
        }),
      },
    }));
  },
});
const { containerOf } = await import("../lib/container");
const w = containerOf("main");

let bad = 0;
const check = (name: string, ok: boolean, why = "") => {
  console.log(`${ok ? "ok" : "FAIL"}: ${name}${ok ? "" : ` ${why}`}`);
  if (!ok) bad++;
};

const objects = new Map<string, Uint8Array>();
let puts = 0;
const bindings = {
  AGENT_CLOUD_SECRET: toB64(crypto.getRandomValues(new Uint8Array(32))),
  STORAGE: {
    put: async (k: string, v: Uint8Array) => void (puts++, objects.set(k, v)),
    get: async (k: string) => (objects.has(k) ? { arrayBuffer: async () => objects.get(k)!.slice().buffer } : null),
  } as unknown as R2Bucket,
};
let state: CopyState | undefined;
let env = "";
let bearer = "";
const times: number[] = [];
/** 見回り1回分。lib/lifecycle.ts の tick と同じ順に呼ぶ */
async function tick() {
  const t = await w.turns(true, state?.through ?? "");
  const before = puts;
  const read = async (thread: string) => {
    const t0 = performance.now();
    const c = await w.threadCopy(bearer, thread);
    times.push(performance.now() - t0);
    return c;
  };
  state = await copyMoved({ env, moved: t.moved, state, max: 5, until: Number.POSITIVE_INFINITY, now: Date.now, version: w.t3Version, read, bindings, failed: async (id, e) => check(`${id} を写す`, false, String(e)) });
  return { puts: puts - before, moved: Array.isArray(t.moved) ? t.moved.length : -1, active: t.active };
}
const items = (t: Transcript | null) => Object.values(t?.items ?? {}) as { type: string; output?: unknown; diffStr?: string }[];
/** コマンドの文に目印は無いので、見つかれば出力か diff である */
const has = (t: Transcript | null, type: string, text: string) => items(t).some((i) => i.type === type && JSON.stringify(i).includes(text));

try {
  await must(["run", "-d", "--platform", "linux/amd64", "--security-opt", "seccomp=unconfined", "--security-opt", "systempaths=unconfined", "--cap-drop", "ALL", ...caps.flatMap((c) => ["--cap-add", c]), "--memory", "6g", "-p", "127.0.0.1::3780", "--name", C, IMAGE]);
  await must(["cp", "-q", new URL("transcript-models.mjs", import.meta.url).pathname, `${C}:/opt/models.mjs`]);
  await must(["exec", "-u", "0", C, "sh", "-c", "chmod 644 /opt/models.mjs; mkdir -p /etc/cloudflare/certs; touch /etc/cloudflare/certs/cloudflare-containers-ca.crt; for h in api.anthropic.com statsig.anthropic.com api.openai.com chatgpt.com ab.chatgpt.com; do echo \"127.0.0.1 $h\" >> /etc/hosts; done"]);
  const setup = `mkdir -p ~/.codex ~/work/demo /tmp/agent-cloud
printf 'model_provider = "mock"\\n[model_providers.mock]\\nname = "mock"\\nbase_url = "http://127.0.0.1:9988/v1"\\nwire_api = "responses"\\nrequires_openai_auth = false\\nsupports_websockets = false\\n' > ~/.codex/config.toml
cd ~/work/demo && git init -q -b main && echo demo > README.md && git add -A && git -c user.name=t -c user.email=t@example.com commit -q -m init
nohup node /opt/models.mjs > /tmp/models.log 2>&1 &
sleep 1; /opt/agent-cloud/start-t3.sh`;
  await must(asNode(["sh", "-ec", setup], { ANTHROPIC_BASE_URL: "http://127.0.0.1:9901", ANTHROPIC_API_KEY: "fake-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }));
  await w.waitForT3();
  base = `http://${(await must(["port", C, "3780"])).split("\n")[0]}`;
  env = (await w.environmentId())!;
  bearer = await w.issueBearer();
  await must(asNode(["t3", "project", "add", "/home/node/work/demo"]));

  // 偽の Responses API は code mode の exec を返す。使えるモデルは Codex の版で変わるので、t3 が最初に出すものを選ぶ
  const none = await docker(asNode(["sh", "-c", "cd ~/work/demo && t3 thread start . x --provider codex --model none 2>&1; true"]));
  const model = new TextDecoder().decode(none.stdout).match(/Advertised models: ([^,\s]+)/)?.[1];
  if (!model) throw new Error("t3 が Codex のモデルを1つも出さない");

  const start = async (title: string, provider: string, model: string): Promise<string> =>
    JSON.parse((await must(asNode(["sh", "-c", `cd ~/work/demo && exec t3 thread start . "SCN:main run" --title ${title} --provider ${provider} --model ${model} --json`]))).split("\n").pop()!).threadId;
  const [claude, codex] = await Promise.all([start("claude-copy", "claudeAgent", "claude-haiku-5-5"), start("codex-copy", "codex", model)]);

  let whileRunning = 0;
  let lateBefore: boolean | null = null;
  const until = Date.now() + 240_000;
  for (let quiet = 0; quiet < 2 && Date.now() < until; ) {
    const r = await tick();
    if (r.active > 0) whileRunning += r.puts;
    else if (lateBefore === null) lateBefore = has(await readTranscript(env, codex, bindings), "command_execution", "codex-late-output");
    const done = has(await readTranscript(env, codex, bindings), "command_execution", "codex-late-output");
    quiet = done && r.active === 0 && r.puts === 0 ? quiet + 1 : 0;
    await Bun.sleep(3_000);
  }
  check("ターンの途中でも写す", whileRunning > 0);
  const idle = [await tick(), await tick()];
  check("動いていなければ書かない", idle.every((r) => r.puts === 0), JSON.stringify(idle));
  const raw = await must(asNode(["sh", "-c", "grep -l ghp_FAKE0000 ~/.t3/userdata/statev2.sqlite* | wc -l"]));
  check("偽のトークンが t3 の DB にある（伏せる処理の対照）", Number(raw) > 0, raw);

  await must(["rm", "-f", C]);
  const [a, b] = await Promise.all([readTranscript(env, claude, bindings), readTranscript(env, codex, bindings)]);
  const view = (t: Transcript | null) => JSON.stringify(t?.view ?? null);
  check("コンテナを消した後に、Claude Code の会話を読める", view(a).includes("Claude final answer") && a?.title === "claude-copy" && /^\d+\.\d+/.test(a.t3), `title=${a?.title} t3=${a?.t3}`);
  check("Claude Code のコマンドの出力と、diff の本文が入る", has(a, "command_execution", "claude-output") && has(a, "file_change", "claude-line-one"), items(a).map((i) => i.type).join());
  check("偽のトークンは写しに無い", !JSON.stringify(a).includes("ghp_FAKE") && JSON.stringify(a).includes("ghp_…"));
  check("コンテナを消した後に、Codex の会話を読める", view(b).includes("Codex final answer") && b?.title === "codex-copy", `title=${b?.title}`);
  check("Codex のコマンドの出力と、diff の本文が入る", has(b, "command_execution", "codex-output") && has(b, "file_change", "codex-line-one"), items(b).map((i) => i.type).join());
  check("ターンの後に終わったコマンドの出力が、後から写る", lateBefore === false && has(b, "command_execution", "codex-late-output"), `ターンの直後=${lateBefore}`);
  const subs = Object.keys(state?.done ?? {}).length;
  console.log(JSON.stringify({ conversations: objects.size, atThrough: subs, puts, readMs: times.map((x) => Math.round(x)).sort((x, y) => x - y) }));
  for (const [name, t] of [["claude", a], ["codex", b]] as const)
    if (t) console.log(JSON.stringify({ name, viewBytes: Buffer.byteLength(view(t)), items: Object.keys(t.items).length, itemsBytes: Buffer.byteLength(JSON.stringify(t.items)), dropped: t.dropped.length }));
  console.log(JSON.stringify({ r2Bytes: [...objects.values()].map((x) => x.length).sort((x, y) => y - x) }));
} catch (e) {
  check("台本", false, e instanceof Error ? e.message : String(e));
  console.log(new TextDecoder().decode((await docker(["exec", C, "tail", "-c", "1500", "/tmp/agent-cloud/t3.log"])).stdout));
} finally {
  await docker(["rm", "-f", C]);
}
process.exit(bad ? 1 : 0);
