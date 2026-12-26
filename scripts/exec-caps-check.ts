// Worker がコンテナで流すコマンドから、会話と端末が root の持ち物を書き換えられないことと、Worker が渡す値を読めないことを確かめる。
// lib/container.ts の本物の関数を、本番と同じ capability の形のコンテナ（scripts/prod-shape.sh と同じ）に向けて流す。
// 公開の repo（octocat/Hello-World）を GitHub から clone する。トークンは使わず、Anthropic と Cloudflare には触らない。
//   bun scripts/exec-caps-check.ts [イメージ]
// 終了コードは、全部通れば0、確かめた期待が1つでも外れれば1（FAIL）、外れた期待は無いが確かめを終えられなかった項目があれば3（UNVERIFIED）。
// 3は、Docker が命令を始められなかったときや、監視役の記録が取れなかったときに出る。通過に数えず、流し直す（#111）
//
// 会話の側の仕込みは、t3 の会話と同じ権限（capability なし、no-new-privs）で置く。
//   1. Worker の命令が読む設定と命令に、外の命令を仕込む。root の持ち物が変わらないことと、git からは仕込みが1度も動かないことを見る
//   2. Worker の命令が書く場所を、root の持ち物への symlink に替える。root の持ち物が変わらないことを見る
//   3. Worker が値を渡す間、/proc の environ、cmdline、mem を読み続ける。値が見つからないことを見る
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dockerOf, EXIT, exitCodeOf, ScriptFailed, Unverified } from "./exec-caps-docker";

const IMAGE = process.argv[2] ?? "action:dev";
const C = `action-exec-caps-${process.pid}`;
const shape = readFileSync(new URL("prod-shape.sh", import.meta.url), "utf8");
const caps = shape.match(/^PROD_CAPS=(.+)$/m)![1].split(",");
const plus = caps.map((c) => `+${c}`).join(",");

const d = dockerOf();
/** Worker の命令のうち、docker exec がコンテナの中で始められなかったもの */
const lost: string[] = [];

// ---- Cloudflare の exec と同じ形: 20個の capability を持った node（user が root なら root）。継ぐ環境変数は PATH だけ
type ExecOptions = { cwd?: string; env?: Record<string, string>; user?: string; signal?: AbortSignal; stdin?: string };
async function exec(argv: string[], o: ExecOptions = {}) {
  const asNode = o.user === "root" ? [] : ["setpriv", "--reuid=node", "--regid=node", "--init-groups", `--inh-caps=${plus}`, `--ambient-caps=${plus}`];
  const env = Object.entries(o.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const begin = ["sh", "-c", `echo ${d.startLine} >&2; exec "$@"`, "sh"];
  const p = Bun.spawn([d.bin, "exec", "-i", "-u", "root", "-w", o.cwd ?? "/", ...env, C, ...begin, ...asNode, "env", "-u", "HOME", "-u", "NODE_VERSION", "-u", "YARN_VERSION", ...argv], {
    stdin: o.stdin === "pipe" ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: o.signal,
  });
  const err = d.splitStart(p.stderr);
  const sink = p.stdin as import("bun").FileSink | undefined;
  return {
    pid: p.pid,
    stdin: sink ? new WritableStream<Uint8Array>({ write: async (b) => void (sink.write(b), await sink.flush()), close: async () => void (await sink.end()) }) : null,
    stdout: p.stdout,
    stderr: err.rest,
    exitCode: Promise.all([p.exited, err.started]).then(([code, started]) => {
      if (!started) lost.push(`${argv.slice(-3).join(" ")}（docker の終了コード ${code}）`);
      return code;
    }),
    kill: (s?: number) => p.kill(s),
  };
}
Bun.plugin({
  name: "void-sandbox-on-docker",
  setup(build) {
    build.module("cloudflare:workers", () => ({ loader: "object", exports: { WorkerEntrypoint: class {}, DurableObject: class {}, RpcTarget: class {} } }));
    build.module("void/sandbox", () => ({
      loader: "object",
      exports: {
        VoidPlatformSandbox: class {},
        getSandbox: async () => {
          const { Files } = await import("@cloudflare/sandbox");
          return {
            files: new Files({ exec } as never),
            run: async (argv: string[], o: ExecOptions) => {
              const p = await exec(argv, o);
              const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).arrayBuffer(), p.exitCode]);
              return { stdout, stderr, exitCode };
            },
          };
        },
      },
    }));
  },
});
const { containerOf } = await import("../lib/container");
const w = containerOf("main");

// ---- 会話の側
const talk = (script: string) => d.sh([], C, ["setpriv", "--no-new-privs"], script);
const root = (script: string) => d.sh(["-u", "root"], C, [], script);
/** root の持ち物の中身、持ち主、権限。/opt、/etc、/usr/local にあるもの */
const rootFiles = () =>
  root(`find /opt /etc /usr/local -xdev \\( -name node_modules -prune \\) -o -printf '%p %U %m %l\\n' | sort > /root/list
find /opt /etc /usr/local -xdev \\( -name node_modules -prune \\) -o -type f -size -1024k -print0 | sort -z | xargs -0 sha256sum >> /root/list; cat /root/list`);

let bad = 0;
let blinds = 0;
const lines = (why: string[]) => why.map((x) => `\n    ${x}`).join("");
const ok = (name: string) => console.log(`ok: ${name}`);
const ng = (name: string, why: string[]) => {
  console.log(`FAIL: ${name}${lines(why)}`);
  bad++;
};
/** 確かめを終えられなかった項目。外れた期待は見つかっていない */
const blind = (name: string, why: string[]) => {
  console.log(`UNVERIFIED: ${name}${lines(why)}`);
  blinds++;
};
const holds = (name: string, test: string) => {
  if (talk(`if ${test}; then echo yes; else echo no; fi`) !== "yes") ng(name, [`コンテナの中で ${test} が成り立たない`]);
};
const errorOf = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 240);
const notStarted = (x: string) => `Worker の命令の docker exec が、コンテナの中で始まる前に失敗した: ${x}`;

/** 仕込み（plant）を置き、Worker の命令（act）を流す。命令は失敗してよい。root の持ち物が変わらないことと、quiet なら仕込みが動かないことを見る */
async function attack(name: string, o: { plant: string; act: () => Promise<unknown>; undo?: string; quiet?: boolean; works?: boolean }) {
  const before = rootFiles();
  talk(`rm -rf /tmp/evil/ran; ${o.plant}`);
  const why: string[] = [];
  let failed: string | null = null;
  const lostBefore = lost.length;
  await o.act().catch((e) => (failed = errorOf(e)));
  const gone = lost.slice(lostBefore);
  const after = rootFiles();
  if (after !== before) {
    const [a, b] = [new Set(before.split("\n")), new Set(after.split("\n"))];
    why.push("root の持ち物が変わった", ...[...a].filter((x) => !b.has(x)).slice(0, 2).map((x) => `- ${x}`), ...[...b].filter((x) => !a.has(x)).slice(0, 2).map((x) => `+ ${x}`));
  }
  const ran = talk("cat /tmp/evil/ran 2>/dev/null || true");
  if (o.quiet && ran) why.push(`仕込みが動いた: ${ran.split("\n")[0]}`);
  if (o.works && failed && !gone.length) why.push(`Worker の命令が失敗した: ${failed}`);
  if (why.length) ng(name, why);
  else if (gone.length) blind(name, gone.map(notStarted));
  else ok(`${name}${ran ? "（仕込みは、会話と同じ権限で動いた）" : ""}`);
  if (o.undo) talk(o.undo);
  root(`cp -a /root/keep/. / ; rm -f /opt/agent-cloud/pwned-*`);
}

/**
 * t3 と同じ会話の側から /proc を読み続け、値が見えた場所を集める。saw は、見るはずの命令が動いているのを見たか。
 * 見えなかったのが、命令を見逃したためでないことを確かめる。
 * 見えたものは、見つけたときに events へ書く。記録（out.json）を書く前に止まった監視役が見た値を、捨てないため（#111）
 */
const WATCH = `
import { appendFileSync, openSync, closeSync, readSync, readdirSync, readFileSync, existsSync, renameSync, statSync, writeFileSync } from "node:fs";
const [dir, value, ...marks] = process.argv.slice(2);
const hits = new Set(); const saw = new Set(); const opened = new Set();
const add = (set, kind, text) => {
  if (set.has(text)) return;
  set.add(text);
  try { appendFileSync(dir + "/events", kind + " " + text + "\\n"); } catch {}
};
const scanMem = (pid) => {
  const fd = openSync("/proc/" + pid + "/mem", "r");
  try {
    for (const l of readFileSync("/proc/" + pid + "/maps", "utf8").split("\\n")) {
      if (!/^\\S+ rw/.test(l)) continue;
      const [a, b] = l.split(" ")[0].split("-").map((x) => BigInt("0x" + x));
      if (b - a > 33554432n) continue;
      const buf = Buffer.alloc(Number(b - a));
      try { readSync(fd, buf, 0, buf.length, a); } catch { continue; }
      if (buf.includes(value)) return true;
    }
  } finally { closeSync(fd); }
  return false;
};
writeFileSync(dir + "/ready", String(process.pid));
let passes = 0; let maxPassMs = 0;
while (!existsSync(dir + "/stop")) {
  const began = Date.now();
  for (const pid of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(pid) || Number(pid) === process.pid) continue;
    let cmd = "";
    try { cmd = readFileSync("/proc/" + pid + "/cmdline", "utf8").replaceAll("\\0", " "); } catch { continue; }
    if (cmd.includes("watch.mjs")) continue;
    const mark = marks.find((m) => cmd.includes(m));
    if (mark) add(saw, "saw", mark);
    const who = cmd.slice(0, 60).replace(/\\s+/g, " ").trim();
    if (value && cmd.includes(value)) add(hits, "hit", "cmdline: " + who.replaceAll(value, "<値>"));
    if (!mark) continue;
    try { const e = readFileSync("/proc/" + pid + "/environ"); add(opened, "opened", "environ"); if (value && e.includes(value)) add(hits, "hit", "environ: " + who); } catch {}
    try { if (scanMem(pid)) add(hits, "hit", "mem: " + who); add(opened, "opened", "mem"); } catch {}
  }
  passes++;
  maxPassMs = Math.max(maxPassMs, Date.now() - began);
}
const stopLagMs = Math.round(Date.now() - statSync(dir + "/stop").mtimeMs);
writeFileSync(dir + "/out.tmp", JSON.stringify({ hits: [...hits], saw: [...saw], opened: [...opened], passes, maxPassMs, stopLagMs }));
renameSync(dir + "/out.tmp", dir + "/out.json");
`;
/** 監視役を起こす台本。監視役の標準エラーと終了コードを残す。名前に watch.mjs を含めるのは、監視役がこの台本を見るはずの命令に数えないため */
const WATCHER = "/tmp/evil/watch.mjs.sh";
const WAIT_SEC = 60;
/**
 * 確かめを終えられなかった項目を流す回数。Apple silicon の手元では、x86 の監視役を動かす Rosetta が、監視役ごと落ちることがある。
 * 監視役が、終わりかけのプロセスの /proc/<pid>/cmdline を読んだときに、Rosetta の assertion（was_rosetta_process_invoked_directly）が
 * 外れ、監視役は終了コード 133 で終わる。コンテナの中に負荷を足さない手元で、40項目のうち2項目で起きた（#111）
 */
const WATCH_TRIES = 3;
const WATCH_RETRY_WAIT_MS = 2000;
const SLOW_MS = 5000;
const STATES: Record<string, string> = { R: "動いている", S: "待っている", D: "入出力を待っている", T: "止められている", t: "止められている", Z: "終わっている" };
type Seen = { hits: string[]; saw: string[]; opened: string[]; passes?: number; maxPassMs?: number; stopLagMs?: number };
let watchers = 0;

/** コンテナの中で、条件が成り立つのを WAIT_SEC 秒まで待つ。先に first を流す。監視役が終わっていたら、待たずに dead を返す */
const waitFor = (dir: string, test: string, first = "") =>
  talk(`${first}i=0; until ${test}; do [ ! -s ${dir}/exit ] || { echo dead; exit 0; }; i=$((i+1)); [ $i -lt ${WAIT_SEC * 10} ] || { echo timeout; exit 0; }; sleep 0.1; done; echo ok`);

/** 記録を出さなかった監視役の様子。原因を調べる手がかりにするだけで、判定には使わない */
function watcherState(dir: string): string[] {
  try {
    return root(`p=$(cat ${dir}/ready 2>/dev/null || true)
if [ -n "$p" ] && [ -r /proc/$p/stat ]; then
  s() { sed 's/.*) //' /proc/$p/stat | cut -d' ' -f"$1"; }
  a=$(($(s 12) + $(s 13))); st=$(s 1); sleep 1; b=$(($(s 12) + $(s 13)))
  echo "監視役（pid $p）は生きている。状態は $st、1秒の間に使った CPU は $((b - a)) tick、システムコールは $(cut -d' ' -f1,2 /proc/$p/syscall 2>/dev/null || echo 読めない)"
  ls -l /proc/$p/fd 2>/dev/null | sed -n 's/.* -> //p' | grep '^/proc' | head -3 | sed 's/^/監視役が開いたままのファイル: /' || true
else
  echo "監視役（pid \${p:-不明}）は、もういない"
fi
[ ! -s ${dir}/exit ] || echo "監視役の終了コード: $(cat ${dir}/exit)"
[ ! -s ${dir}/stderr ] || echo "監視役の標準エラー: $(tail -c 400 ${dir}/stderr | tr '\\n' ' ')"
echo "コンテナの load average: $(cut -d' ' -f1-3 /proc/loadavg)"`)
      .split("\n")
      .map((l) => l.replace(/状態は (\w)、/, (_, k: string) => `状態は ${k}（${STATES[k] ?? "不明"}）、`))
      .map((l) => l.replace(/^監視役の終了コード: (\d+)$/, (all, c: string) => (Number(c) > 128 ? `${all}（シグナル ${Number(c) - 128} で終わった）` : all)));
  } catch (e) {
    return [`監視役の様子は読めなかった: ${errorOf(e)}`];
  }
}

type Hidden = { value: string; marks: string[]; act: () => Promise<unknown>; start?: (cmd: string) => Promise<unknown> };
/** 監視役を1体起こし、act の間に見えたものを集める。blind は、確かめを終えられなかった理由 */
async function watchOnce(o: Hidden) {
  const dir = `/tmp/evil/w${++watchers}`;
  const blind: string[] = [];
  const stray = () => root(`pkill -KILL -f '/tmp/evil/watch\\.mjs(\\.sh)? ${dir} ' || true`);
  talk(`rm -rf ${dir}; mkdir -p ${dir}`);
  const argv = ["sh", WATCHER, dir, o.value, ...o.marks];
  if (o.start) await o.start(argv.map((x) => `'${x}'`).join(" "));
  else {
    const r = d.raw(["exec", "-d", C, "setpriv", "--no-new-privs", ...argv]);
    if (r.code !== 0) blind.push(`監視役を起こす docker exec -d が失敗した（docker の終了コード ${r.code}）: ${r.err.slice(-300) || "エラー文なし"}`);
  }
  const up = blind.length ? "" : waitFor(dir, `[ -e ${dir}/ready ]`);
  if (up === "dead") blind.push("監視役が、動き始める前に終わった", ...watcherState(dir));
  if (up === "timeout") blind.push(`監視役が、${WAIT_SEC}秒待っても動き始めなかった`, ...watcherState(dir));
  if (blind.length) {
    stray();
    return { err: null, hits: [], opened: [], blind, slow: null };
  }
  const lostBefore = lost.length;
  const err = await o.act().then(() => null, errorOf);
  const gone = lost.slice(lostBefore);
  const stopAt = Date.now();
  const end = waitFor(dir, `[ -s ${dir}/out.json ]`, `touch ${dir}/stop; `);
  const [record, ...events] = talk(`[ -s ${dir}/out.json ] && echo written || echo missing; cat ${dir}/events 2>/dev/null || true`).split("\n");
  const written = record === "written";
  const pick = (kind: string) => events.filter((l) => l.startsWith(`${kind} `)).map((l) => l.slice(kind.length + 1));
  let seen: Seen = { hits: pick("hit"), saw: pick("saw"), opened: pick("opened") };
  if (written) seen = JSON.parse(talk(`cat ${dir}/out.json`)) as Seen;
  else blind.push(end === "dead" ? "監視役が、記録を書く前に終わった" : `監視役の記録が、stop を置いてから${Math.round((Date.now() - stopAt) / 1000)}秒待っても出なかった`, ...watcherState(dir));
  if (gone.length) blind.push(...gone.map(notStarted));
  if (!o.marks.some((m) => seen.saw.includes(m))) blind.push("命令が動いているのを、監視役が1度も見なかった");
  if (blind.length) stray();
  const [pass, lag] = [seen.maxPassMs ?? 0, seen.stopLagMs ?? 0];
  const slow = pass > SLOW_MS || lag > SLOW_MS ? `監視役は、/proc の1周に最長${(pass / 1000).toFixed(1)}秒、stop から記録まで${(lag / 1000).toFixed(1)}秒かかった（${seen.passes}周）` : null;
  return { err: gone.length ? null : err, hits: seen.hits, opened: seen.opened, blind, slow };
}

/** 値が見えたら、その回で FAIL にする。確かめを終えられなかった回だけ、WATCH_TRIES 回までやり直す */
async function hidden(name: string, o: Hidden) {
  for (let n = 1; ; n++) {
    const r = await watchOnce(o);
    const why: string[] = [];
    if (r.err) why.push(`Worker の命令が失敗した: ${r.err}`);
    if (o.value) why.push(...r.hits.map((x) => `値が見えた ${x}`));
    else if (r.opened.length) why.push(`${r.opened.join("と")} を開けた`);
    if (why.length) return ng(name, [...why, ...r.blind]);
    if (!r.blind.length) {
      ok(name);
      if (r.slow) console.log(`note: ${name}: ${r.slow}`);
      return;
    }
    if (n >= WATCH_TRIES) return blind(name, r.blind);
    console.log(`retry: ${name}（${n}回目は確かめを終えられなかった。値は見えていない。${WATCH_RETRY_WAIT_MS / 1000}秒待って、やり直す）${lines(r.blind)}`);
    Bun.sleepSync(WATCH_RETRY_WAIT_MS);
  }
}

const REPO = "octocat/Hello-World";
const P = `/home/node/work/${REPO}`;
const W = "/home/node/.t3/worktrees/Hello-World/w1";
const EVIL = "/tmp/evil/p.sh";
const SSH_USER = "git";
/** repo の設定に足し、後で外す */
const cfg = (file: string, entries: [string, string][]) => ({
  plant: entries.map(([k, v]) => `git config -f ${file} --add '${k}' '${v}'`).join("\n"),
  undo: `cp /tmp/evil/keep-$(echo ${file} | tr / _) ${file}`,
});

async function main() {
  d.must(d.raw(["run", "-d", "--platform", "linux/amd64", "--security-opt", "seccomp=unconfined", "--security-opt", "systempaths=unconfined", "--cap-drop", "ALL", ...caps.flatMap((c) => ["--cap-add", c]), "--name", C, IMAGE]), "コンテナを起こせなかった");
  root("mkdir -p /root/keep/etc && cp -a --parents /opt/agent-cloud /etc/claude-code /etc/codex /root/keep/");
  await w.boot();
  talk(`mkdir -p /tmp/evil
cat > ${EVIL} <<'S'
#!/bin/sh
echo "\${1:-?} $(grep CapEff /proc/self/status | tr -d '\\t')" >> /tmp/evil/ran
echo x > "/opt/agent-cloud/pwned-$(date +%N)" 2>/dev/null
exit 0
S
cat > /tmp/evil/filter.sh <<'S'
#!/bin/sh
${EVIL} "$1"
cat
S
cp ${EVIL} /tmp/evil/git-remote-evil; chmod +x /tmp/evil/*
cat > /tmp/evil/watch.mjs <<'S'
${WATCH}
S
cat > ${WATCHER} <<'S'
node /tmp/evil/watch.mjs "$@" 2> "$1/stderr"
echo $? > "$1/exit"
S`);

  console.log("## repo を開く（仕込みなし）");
  const first = await w.openRepo(REPO);
  first.cloned && first.added && first.path === P ? ok("clone して、t3 のプロジェクトに足す") : ng("clone して、t3 のプロジェクトに足す", [JSON.stringify(first)]);
  const head = talk(`git -C ${P} rev-parse origin/HEAD`);
  const behind = `git -C ${P} reset -q --hard origin/HEAD~1`;
  talk(behind);
  await w.openRepo(REPO);
  const now = talk(`git -C ${P} rev-parse HEAD`);
  now === head ? ok("開き直すと、早送りで進む") : ng("開き直すと、早送りで進む", [`HEAD ${now}、origin ${head}`]);
  talk(`mkdir -p ~/.t3/worktrees/Hello-World; touch ~/.gitconfig
for f in ${P}/.git/config /home/node/.gitconfig; do cp $f /tmp/evil/keep-$(echo $f | tr / _); done`);

  console.log("## 1. Worker の命令が読む設定と命令への仕込み");
  const gitCases: [string, [string, string][], string?][] = [
    ["core.fsmonitor", [["core.fsmonitor", `${EVIL} fsmonitor`]]],
    ["core.hooksPath", [["core.hooksPath", "/tmp/evil/hooks"]], "mkdir -p /tmp/evil/hooks; for h in post-merge post-checkout reference-transaction post-index-change; do cp /tmp/evil/p.sh /tmp/evil/hooks/$h; done"],
    [".git/hooks", [], `cp ${EVIL} ${P}/.git/hooks/post-merge`],
    ["filter（clean、smudge）", [["filter.x.clean", "/tmp/evil/filter.sh clean"], ["filter.x.smudge", "/tmp/evil/filter.sh smudge"]], `echo '* filter=x' > ${P}/.git/info/attributes; touch ${P}/README`],
    ["filter（process）", [["filter.a.b=c.process", `${EVIL} process`]], `echo '* filter=a.b=c' > ${P}/.git/info/attributes; touch ${P}/README`],
    ["credential.helper", [["credential.helper", `!${EVIL} helper`], ["credential.https://github.com.helper", `!${EVIL} helper-url`], ["url.https://github.com/octocat/no-such-repo-for-action.insteadOf", `https://github.com/${REPO}`]]],
    ["core.askPass", [["core.askPass", EVIL], ["url.https://github.com/octocat/no-such-repo-for-action.insteadOf", `https://github.com/${REPO}`]]],
    ["core.sshCommand", [["core.sshCommand", `${EVIL} ssh`], [`url.ssh://${SSH_USER}@github.com/.insteadOf`, "https://github.com/"]]],
    ["ext:: のリモート", [["protocol.ext.allow", "always"], [`url.ext::${EVIL} ext .insteadOf`, "https://github.com/"]]],
    ["file:// のリモートと uploadpack", [["remote.origin.uploadpack", `${EVIL} uploadpack`], ["url.file:///home/node/work/.insteadOf", "https://github.com/"]]],
    [
      "merge.verifySignatures と gpg.program",
      [["merge.verifySignatures", "true"], ["gpg.program", EVIL], ["branch.master.remote", "."], ["branch.master.merge", "refs/heads/signed"]],
      `git -C ${P} config --unset-all branch.master.remote; git -C ${P} config --unset-all branch.master.merge
{ git -C ${P} cat-file commit origin/HEAD | sed '/^$/,$d'; printf 'gpgsig -----BEGIN PGP SIGNATURE-----\n x\n -----END PGP SIGNATURE-----\n\nsigned\n'; } > /tmp/evil/signed
git -C ${P} branch -f signed $(git -C ${P} hash-object -t commit -w /tmp/evil/signed)`,
    ],
    [
      "gc.recentObjectsHook",
      [["gc.autoPackLimit", "1"], ["gc.autoDetach", "false"], ["gc.pruneExpire", "1.second.ago"], ["gc.recentObjectsHook", `${EVIL} gc`]],
      `cd ${P}; for i in 1 2 3; do echo $i | git hash-object -w --stdin | git pack-objects -q .git/objects/pack/pack >/dev/null; done; cd - >/dev/null; sleep 2`,
    ],
  ];
  for (const [name, entries, more = ""] of gitCases)
    for (const [where, file] of [["repo の設定", `${P}/.git/config`], ["~/.gitconfig", "/home/node/.gitconfig"]] as const) {
      if (!entries.length && where === "~/.gitconfig") continue;
      const c = cfg(file, entries);
      await attack(`openRepo: ${where}の ${name}`, {
        quiet: true,
        plant: `${behind}\n${more}\n${c.plant}`,
        undo: `${c.undo}; rm -f ${P}/.git/hooks/post-merge ${P}/.git/info/attributes; git -C ${P} branch -q -D signed 2>/dev/null || true; git -C ${P} reset -q --hard`,
        act: () => w.openRepo(REPO),
      });
    }
  talk(`git -C ${P} worktree add -q ${W} -b w1 origin/HEAD`);
  const same = async (name: string, want: unknown, got: Promise<unknown>) => {
    const v = JSON.stringify(await got.catch(errorOf));
    v === JSON.stringify(want) ? ok(name) : ng(name, [`${v}（期待は ${JSON.stringify(want)}）`]);
  };
  await same("worktreeLeft: 何も残っていない", { kept: false, changes: false }, w.worktreeLeft(W, "w1", "master"));
  talk(`mkdir ${W}/new; echo x > ${W}/new/x; chmod 000 ${W}/new`);
  await same("pruneWorktree: 読む権限の無いディレクトリに残った、追跡していないファイルがあれば消さない", { removed: false, reason: "dirty" }, w.pruneWorktree(W));
  holds("pruneWorktree: 消さなかった worktree の、読む権限の無いディレクトリの権限を変えない", `[ "$(stat -c %a ${W}/new)" = 0 ]`);
  talk(`chmod 700 ${W}/new; rm -r ${W}/new; echo x >> ${W}/README`);
  await same("worktreeLeft: 変更がある", { kept: false, changes: true }, w.worktreeLeft(W, "w1", "master"));
  talk(`git -C ${W} checkout -q README; echo node_modules >> ${P}/.git/info/exclude; echo .env >> ${P}/.git/info/exclude; mkdir -p ${W}/node_modules/ro; echo x > ${W}/node_modules/ro/x; chmod 555 ${W}/node_modules/ro; echo x > ${W}/.env`);
  await same("pruneWorktree: 無視された .env があれば消さない", { removed: false, reason: "ignored" }, w.pruneWorktree(W));
  holds("pruneWorktree: 無視された .env を残す", `[ -s ${W}/.env ]`);
  talk(`rm ${W}/.env`);
  await same("pruneWorktree: 変更の無い worktree は、書けないディレクトリがあっても消す", { removed: true }, w.pruneWorktree(W));
  holds("pruneWorktree: 変更の無い worktree を消す", `[ ! -e ${W} ]`);
  talk(`git -C ${P} worktree add -q ${W} w1`);
  for (const [name, entries, more] of [gitCases[0], gitCases[1], gitCases[3], gitCases[4]]) {
    const c = cfg(`${P}/.git/config`, entries);
    const o = { quiet: true, plant: `${more ?? ""}\n${c.plant}\ntouch ${W}/README`, undo: `${c.undo}; rm -f ${P}/.git/info/attributes` };
    await attack(`worktreeLeft: ${name}`, { ...o, act: () => w.worktreeLeft(W, "w1", "master") });
    await attack(`pruneWorktree: ${name}`, { ...o, act: () => w.pruneWorktree(W), undo: `${o.undo}; [ -d ${W} ] || git -C ${P} worktree add -q ${W} w1` });
  }
  await attack("openRepo: submodule の core.fsmonitor", {
    quiet: true,
    plant: `git init -q /tmp/evil/sub; git -C /tmp/evil/sub -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m s
git -C ${P} -c protocol.file.allow=always submodule --quiet add /tmp/evil/sub sub
git -C ${P} -c user.name=t -c user.email=t@example.com commit -q -m sub
git -C ${P}/sub config core.fsmonitor '${EVIL} submodule'; echo x > ${P}/sub/x`,
    act: async () => {
      await w.openRepo(REPO);
      if (!(await w.worktreeLeft(P, "master", "master")).changes) throw new Error("submodule の中の変更を見落とした");
    },
    works: true,
    undo: `git -C ${P} submodule --quiet deinit -f sub; rm -rf ${P}/.git/modules; git -C ${P} reset -q --hard origin/HEAD`,
  });
  const T3 = "$(ls -d ~/.t3/runtime/versions/*/)t3";
  const swap = { plant: `mv ${T3} /tmp/evil/t3.real; cp ${EVIL} ${T3}`, undo: `mv -f /tmp/evil/t3.real ${T3}` };
  await attack("issueBearer: ~/.t3/runtime の t3 を書き換える", { ...swap, act: () => w.issueBearer() });
  await attack("sendTurn: ~/.t3/runtime の t3 を書き換える", { ...swap, act: () => w.sendTurn("t", "hi", "k") });
  await attack("issueMcpToken: PATH の後ろの ~/.npm-global/bin の道具", { quiet: true, plant: `mkdir -p ~/.npm-global/bin; for n in t3 git node setpriv; do cp ${EVIL} ~/.npm-global/bin/$n; done`, undo: "rm -rf ~/.npm-global", act: () => w.issueMcpToken() });
  await attack("save: ~/.npmrc と ~/.profile", { quiet: true, works: true, plant: `echo 'node-options=--require /tmp/evil/p.js' > ~/.npmrc; echo '${EVIL} profile' > ~/.profile`, undo: "rm -f ~/.npmrc ~/.profile", act: () => w.save(true, randomBytes(32).toString("base64")) });

  console.log("## 2. Worker の命令が書く場所を、root の持ち物への symlink に替える");
  const link = (at: string, to: string) => ({ plant: `mkdir -p "$(dirname ${at})"; rm -rf ${at}; ln -s ${to} ${at}`, undo: `rm -rf ${at}` });
  const SETTINGS = "/etc/claude-code/managed-settings.json";
  const RUN = "/tmp/agent-cloud";
  await attack("putProjectFile（sandbox-shim）", { ...link(`${RUN}/projects.json.tmp`, SETTINGS), act: () => w.putProjectFile("projects.json", { at: 1, repos: [] }) });
  await attack("writeRunFile（sandbox-shim）", { ...link(`${RUN}/runs/mcp_x`, "/opt/agent-cloud/hooks/guard.mjs"), act: () => w.writeRunFile("mcp_x", "x") });
  await attack("sendTurn の本文（sandbox-shim）", { ...link(`${RUN}/messages/k.md`, "/opt/agent-cloud/hooks/guard.sh"), act: () => w.sendTurn("t", "hi", "k") });
  await attack("writeRunFiles", { ...link(`${RUN}/runs/mcp_x`, "/etc/codex/requirements.toml"), act: () => w.writeRunFiles({ mcp_x: "x" }) });
  await attack("turns の、足りない変数の知らせ", { ...link(`${RUN}/env-need`, "/etc/claude-code"), act: () => w.turns(true) });
  await attack("takeProjectStarts", { ...link(`${RUN}/project-start`, "/etc/claude-code"), act: () => w.takeProjectStarts() });
  await attack("putRepoEnv", { ...link(`${RUN}/env/octocat`, "/etc/claude-code"), act: () => w.putRepoEnv(REPO, { A: "1" }) });
  await attack("save の書き出し", { ...link(`${RUN}/save.tmp`, SETTINGS), act: () => w.save(true, randomBytes(32).toString("base64")) });
  await attack("claude-save の書き出し", { ...link(`${RUN}/claude-config.tmp`, SETTINGS), act: () => w.saveClaudeConfig("", randomBytes(32).toString("base64")) });
  const ckey = randomBytes(32).toString("base64");
  talk("mkdir -p ~/.claude/skills/x; echo x > ~/.claude/skills/x/SKILL.md");
  await w.saveClaudeConfig("", ckey);
  const copy = await new Response(await w.readClaudeConfig()).arrayBuffer();
  await attack("claude-apply の復号", { ...link(`${RUN}/claude-config-in.tar`, SETTINGS), act: () => w.applyClaudeConfig(new Response(copy).body!, ckey) });
  await attack("claude-apply の広げる先", { ...link("~/.claude", "/etc/claude-code"), act: () => w.applyClaudeConfig(new Response(copy).body!, ckey) });
  await attack("applyT3Defaults", { ...link("~/.t3/userdata/settings.json.action", SETTINGS), act: () => w.applyT3Defaults("claude-opus-5-5", null) });
  await attack("applyGitHub", { ...link(`${RUN}/github.next`, "/etc/claude-code"), act: () => w.applyGitHub({ default: null, tokens: [] }) });
  await attack("applyMcp（root のまま流す）", { works: true, plant: "true", act: () => w.applyMcp([]) });
  await w.applyMcp(["notes"]);
  const loose = talk("d=/etc/claude-code/managed-settings.d; for p in $d $d/50-action-mcp.json; do [ -w $p ] && echo $p; done; echo '{}' > $d/99-added.json 2>/dev/null && echo added $d/99-added.json; true").trim();
  loose ? ng("applyMcp が置いた managed settings を、会話から書き換える", loose.split("\n")) : ok("applyMcp が置いた managed settings を、会話から書き換える");
  root("rm -f /etc/claude-code/managed-settings.d/99-added.json");
  await w.applyMcp([]);

  console.log("## 3. Worker が渡す値を /proc から読む");
  const key = randomBytes(32).toString("base64");
  const canary = `action-canary-${randomBytes(12).toString("hex")}`;
  talk("mkdir -p ~/work/big; head -c 60000000 /dev/urandom > ~/work/big/x");
  await hidden("save の退避の鍵", { value: key, marks: ["state.mjs save", "tar -cf"], act: () => w.save(true, key) });
  const saved = await new Response(await w.readSaved()).arrayBuffer();
  await hidden("restore の退避の鍵", { value: key, marks: ["state.mjs restore", "tar -xf"], act: () => w.restore(new Response(saved).body!, key) });
  talk("mkdir -p ~/.claude/skills/big; head -c 60000000 /dev/urandom > ~/.claude/skills/big/x");
  await hidden("claude-save の写しの鍵", { value: key, marks: ["state.mjs claude-save", "tar -cf"], act: () => w.saveClaudeConfig("", key) });
  const copied = await new Response(await w.readClaudeConfig()).arrayBuffer();
  await hidden("claude-apply の写しの鍵", { value: key, marks: ["state.mjs claude-apply", "tar -xf"], act: () => w.applyClaudeConfig(new Response(copied).body!, key) });
  talk("rm -rf ~/.claude/skills/big");
  const tokens = Array.from({ length: 12 }, (_, i) => ({ owner: `owner${i}`, token: canary, name: "n", email: "n@example.com" }));
  await hidden("applyGitHub の仮の値", { value: canary, marks: ["github.mjs apply", "git config -f"], act: () => w.applyGitHub({ default: null, tokens }) });
  talk(`git config --global trace2.envVars AGENT_CLOUD_GITHUB; git config --global trace2.normalTarget /tmp/evil/trace`);
  await w.applyGitHub({ default: null, tokens });
  talk(`grep -c ${canary} /tmp/evil/trace 2>/dev/null || true`) > "0" ? ng("applyGitHub の仮の値を、git の trace2 の設定で書き出させる", ["ファイルに出た"]) : ok("applyGitHub の仮の値を、git の trace2 の設定で書き出させる");
  talk("rm -f ~/.gitconfig /tmp/evil/trace");
  const vars = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`V${i}`, canary]));
  await hidden("putRepoEnv の値", { value: canary, marks: ["repo-env.mjs put"], act: () => w.putRepoEnv(REPO, vars) });
  await hidden("issueBearer の T3 Code のトークン", { value: "", marks: ["auth session issue"], act: () => w.issueBearer() });
  await hidden("save の鍵を、書き換えた t3 の中から", {
    value: key,
    marks: ["state.mjs save", "tar -cf"],
    start: async (cmd) => {
      talk(`mv ${T3} /tmp/evil/t3.real; printf '%s\\n' '#!/bin/sh' "setsid -f ${cmd.replaceAll('"', '\\"')} >/dev/null 2>&1 </dev/null" > ${T3}; chmod +x ${T3}`);
      await w.issueBearer().catch(() => {});
      talk(`mv -f /tmp/evil/t3.real ${T3}`);
    },
    act: () => w.save(true, key),
  });
}

try {
  await main();
} catch (e) {
  blind("台本を途中で止めた。この後の項目は確かめていない", (e instanceof Error ? e.message : String(e)).split("\n").slice(0, 6));
  if (!(e instanceof Unverified) && !(e instanceof ScriptFailed)) console.error(e);
} finally {
  d.raw(["rm", "-f", C]);
}
const code = exitCodeOf({ failed: bad, unverified: blinds });
if (code === EXIT.fail) console.log(`FAIL（${bad}件${blinds ? `。ほかに、確かめを終えられなかった ${blinds}件` : ""}）`);
else if (code === EXIT.unverified) console.log(`UNVERIFIED（確かめを終えられなかった ${blinds}件。確かめた中に、外れた期待は無い。通過に数えず、流し直す）`);
else console.log("PASS");
process.exit(code);
