// bun run setup   自分の Cloudflare アカウントに action を入れる。更新も同じ命令。途中で止まったら、もう一度流せば続きから進む
//   --name <名前>       Worker の名前（既定 action）。R2 とコンテナの名前の元にもなる
//   --email <a,b>       ログインしてよいメールアドレス
//   --domain <ホスト名>  独自ドメイン。省くと <名前>.<自分の名前>.workers.dev
//   --account <ID>      使えるアカウントが複数あるとき
//   --plan              調べて計画を出すだけで、何も作らない
//   --yes               確認の質問を飛ばす
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxClassToKeep } from "../lib/legacy-names";
import { MIN_CONTAINERS } from "../lib/limits";
import { hostOf, namesOf, parseSettings, type Settings } from "../lib/settings";
import { ask, Cf, CONFIG, CONFIG_NAME, configCopy, checkAccess, dropLocalImage, flags, imageTagsIn, LOCK, main, readSettings, retryReason, ROOT, say, SECRET, stateDir, step, Stop, Store, voidCli, waitForAddress, withAccess, writeSettings, IMAGE_REPO, type AccessApp } from "./install-lib";

type Who = { authenticated?: boolean; email?: string; accounts?: { id: string; name: string }[] };
type Policy = { name?: string; decision: string; include: unknown[]; exclude?: unknown[]; require?: unknown[] };
const KEEP_IMAGES = 2;

await main(async () => {
  const { value, bool } = flags(process.argv.slice(2), { value: ["--name", "--email", "--domain", "--account"], bool: ["--plan", "--yes"] });
  const here = readSettings();
  // clone し直したときは、前に使った設定の写しから続ける
  const copy = configCopy(stateDir(value["--name"] ?? here?.name ?? "action"));
  const old = here ?? (existsSync(copy) ? parseSettings(JSON.parse(readFileSync(copy, "utf8"))) : null);

  // ---- 1. 手元の道具とアカウント。ここでは何も変えない
  step("Checking this computer and your Cloudflare account");
  if (Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) throw new Stop("Docker is not running. Start Docker Desktop, OrbStack or another Docker engine, then run this again.");
  say("  ok  Docker is running");
  const who = await signIn();
  const accounts = who.accounts ?? [];
  const wanted = value["--account"] ?? old?.accountId;
  let account = wanted ? accounts.find((a) => a.id === wanted) : accounts.length === 1 ? accounts[0] : undefined;
  if (!account && !wanted && accounts.length > 1) {
    accounts.forEach((a, i) => say(`  ${i + 1}. ${a.name} (${a.id})`));
    account = accounts[Number(await ask("Which account? Enter its number")) - 1];
  }
  if (!account) throw new Stop(wanted ? `The signed-in user cannot use account ${wanted}.` : "No Cloudflare account selected. Pass --account <id>.");
  say(`  ok  Cloudflare account: ${account.name} (${account.id})`);
  const cf = new Cf(account.id);

  const plans = await cf.run<{ rate_plan?: { id?: string } }[]>("accounts", "subscriptions", "get").catch(() => null);
  if (!plans) say("  ??  Could not read your subscriptions. Containers need the Workers Paid plan.");
  else if (plans.some((p) => p.rate_plan?.id?.startsWith("workers_paid"))) say("  ok  Workers Paid plan");
  else throw new Stop(`Containers need the Workers Paid plan (from $5 a month). Turn it on at https://dash.cloudflare.com/${account.id}/workers/plans and run this again.`);

  const org = await cf.run<{ auth_domain?: string }>("zero-trust", "organization", "get").catch(() => null);
  if (!org?.auth_domain) throw new Stop("Cloudflare Zero Trust is not set up in this account. Open https://one.dash.cloudflare.com/, choose a team name and a plan (Free is enough), then run this again.");
  const teamDomain = `https://${org.auth_domain}`;
  const logins = await cf.run<{ type: string }[]>("zero-trust", "identity-providers", "list");
  say(`  ok  Zero Trust team: ${org.auth_domain} (login: ${logins.map((l) => l.type).join(", ") || "none yet"})`);

  // ---- 2. 何をどこに入れるか
  const name = value["--name"] ?? old?.name ?? "action";
  if (here && here.name !== name) throw new Stop(`This folder already holds the installation "${here.name}". Use another folder for "${name}", or run \`bun run teardown\` first.`);
  const domain = value["--domain"]?.toLowerCase() ?? old?.domain;
  const given = parseSettings({ ...old, name, accountId: account.id, ...(domain ? { domain } : {}) });
  const store = new Store(name, account.id);
  const st = () => store.state;

  const worker = await cf.worker(name);
  let s: Settings = { ...given, names: { ...given.names, sandboxClass: sandboxClassToKeep(given.names?.sandboxClass, Boolean(worker), namesOf(given).sandboxClass) } };
  const n = namesOf(s);
  if (worker && worker.id !== st().workerId) throw new Stop(`A Worker named "${n.worker}" already exists and was not created by this setup. Choose another --name.`);
  const bucket = await cf.get("r2", "buckets", "get", n.bucket);
  if (bucket && st().bucket !== n.bucket) throw new Stop(`An R2 bucket named "${n.bucket}" already exists and was not created by this setup. Choose another --name.`);
  const container = await cf.containerApp(n.container);
  if (container && container.id !== st().containerAppId && !st().workerId) throw new Stop(`A container application named "${n.container}" already exists and was not created by this setup. Choose another --name.`);
  if (worker && !store.read("master-key")) throw new Stop(`${store.path("master-key")} is missing, but the Worker exists. Put your backup of the key back. A new key cannot open the saved API key or workspace.`);
  if (domain) await checkDomain(cf, domain, worker?.references?.domains?.some((d) => d.hostname === domain) ?? false);
  // ドメインだけを外す出し方が Void に無い。進めると、Access を失った住所が残る
  const left = domain ? [] : (worker?.references?.domains ?? []).map((d) => d.hostname);
  if (left.length) throw new Stop(`${left.join(", ")} still points to this Worker. To go back to workers.dev, open https://dash.cloudflare.com/${account.id}/workers/services/view/${n.worker}/production/settings, remove it under Domains & Routes, then run this again.`);

  const apps = st().accessApps ?? [];
  const current = domain ? apps.find((a) => a.host === domain) : apps.find((a) => a.host.endsWith(".workers.dev"));
  const live = current ? await cf.get("zero-trust", "access", "applications", "get", current.id) : null;
  let emails: string[] = [];
  if (!apps.length) {
    emails = (value["--email"] ?? (bool.has("--plan") ? who.email || "you@example.com" : await ask("Email address allowed to sign in (comma-separated for more)", who.email))).split(",").map((e) => e.trim()).filter(Boolean);
    if (!emails.length || emails.some((e) => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e))) throw new Stop("Enter at least one valid email address.");
  } else if (value["--email"]) say("  --email is ignored: who may sign in is kept in Cloudflare Access. Change it in the Zero Trust dashboard.");

  // ---- 3. 変える前に、何が起きるかを見せる
  const mark = (have: unknown) => (have ? "keep  " : "create");
  step(worker ? "Plan: update" : "Plan: new installation");
  say(`  ${mark(worker)}  Worker "${n.worker}" with a Durable Object, and the encryption key for it`);
  say(`  ${mark(live)}  Cloudflare Access application for the address${emails.length ? `; only ${emails.join(", ")} can sign in` : ""}`);
  if (!logins.length) say("  create  One-time PIN login method (a code sent by email)");
  say(`  ${mark(st().serviceTokenId)}  Access service token that lets the deploy check its own health page`);
  say(`  ${mark(bucket)}  private R2 bucket "${n.bucket}" for encrypted backups of the workspace`);
  say(`  ${worker ? "update" : "create"}  container "${n.container}" (${s.instanceType ?? "standard-1"}), built on this computer and pushed to your account`);
  say(`\n  PUBLIC  https://${hostOf(s) ?? `${n.worker}.<your subdomain>.workers.dev`} ${worker ? "is" : "will be"} on the internet. The Access login is put in front of it first,`);
  say("          and the Worker refuses everything by itself when Access is missing or a login cannot be verified.");
  say("  COSTS   Needs Workers Paid (from $5 a month). Each container is billed only while it runs: at most about $0.08 an hour");
  say(`          on standard-1 at list prices. It stops after ${s.limits?.idleMinutes ?? 15} idle minutes. Up to ${s.limits?.containers ?? MIN_CONTAINERS} run at once, and together they will not run over ${s.limits?.monthlyHours ?? 40} hours a month.`);
  say("          Claude usage is billed by Anthropic to the key or subscription you add later.");
  say(`  FILES   ${store.dir} keeps the key and the list of created resources. Back up master-key.`);
  if (bool.has("--plan")) return say("\nNothing was changed (--plan).");
  if (!bool.has("--yes") && !/^y(es)?$/i.test(await ask("\nContinue? (y/N)", "N"))) throw new Stop("Nothing was changed.");

  // ---- 4. 作る。1つ作るたびに ID を残す
  const remember = () => (writeSettings(s), store.write(CONFIG_NAME, readFileSync(CONFIG, "utf8")));
  remember();
  if (!existsSync(LOCK) && store.read("void.lock.json")) copyFileSync(store.path("void.lock.json"), LOCK);
  selectCloudflare();

  if (!worker || !(await hasSecret(cf, n.worker))) {
    step("Creating the Worker and its encryption key");
    if (!store.read("master-key")) store.write("master-key", Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"));
    // 秘密の値を先に入れると、まだ何も動かない下書きの Worker ができる。その ID と workers.dev の名前を次で使う
    const r = await voidCli(["secret", "put", SECRET], { accountId: account.id, stdin: store.read("master-key")! });
    if (r.code !== 0) throw new Stop("Could not store the encryption key. See the message above.");
  }
  const made = await eventually(() => cf.worker(n.worker));
  if (!made) throw new Stop("The Worker was not created.");
  store.save({ workerId: made.id });

  const dev = made.subdomain?.url ? new URL(made.subdomain.url).hostname : null;
  const workersSubdomain = dev?.startsWith(`${n.worker}.`) && dev.endsWith(".workers.dev") ? dev.slice(n.worker.length + 1, -".workers.dev".length) : s.workersSubdomain;
  if (!workersSubdomain && !domain) throw new Stop(`This account has no workers.dev address yet. Open https://dash.cloudflare.com/${account.id}/workers-and-pages once to get one, or pass --domain, then run this again.`);
  if (workersSubdomain) s = { ...s, workersSubdomain };
  const host = hostOf(s)!;
  say(`  ok  ${n.worker} (${made.id})`);

  step(`Putting the Access login in front of ${host}`);
  if (!logins.length) await cf.run("zero-trust", "identity-providers", "create", "--body", JSON.stringify({ name: "One-time PIN", type: "onetimepin", config: {} }));
  if (!st().serviceTokenId || !store.read("deploy-token.json")) {
    if (st().serviceTokenId) await cf.get("zero-trust", "access", "service-tokens", "delete", st().serviceTokenId!, "--force");
    const t = await cf.run<{ id: string; client_id: string; client_secret: string }>("zero-trust", "access", "service-tokens", "create", "--body", JSON.stringify({ name: `${name}-deploy`, duration: "87600h" }));
    store.write("deploy-token.json", JSON.stringify({ client_id: t.client_id, client_secret: t.client_secret }));
    store.save({ serviceTokenId: t.id });
  }
  let app = st().accessApps?.find((a) => a.host === host);
  if (app && !(await cf.get("zero-trust", "access", "applications", "get", app.id))) app = undefined;
  if (!app) {
    // 住所を変えたときは、前のアプリの「誰を通すか」を引き継ぐ
    const before = st().accessApps?.[0];
    const carried = before ? (await cf.get<{ policies?: Policy[] }>("zero-trust", "access", "applications", "get", before.id))?.policies?.filter((p) => p.decision !== "non_identity") : undefined;
    if (!carried?.length && !emails.length) throw new Stop("The Access application is gone, so it is unknown who may sign in. Delete accessApps from state.json and run this again with --email.");
    const people: Policy[] = carried?.length ? carried.map(({ name, decision, include, exclude, require }) => ({ name, decision, include, exclude, require })) : [{ name: "owner", decision: "allow", include: emails.map((email) => ({ email: { email } })) }];
    const a = await cf.run<{ id: string; aud: string }>("zero-trust", "access", "applications", "create", "--body", JSON.stringify({
      type: "self_hosted", name, domain: host, session_duration: "168h", app_launcher_visible: false,
      policies: [...people, { name: "deploy health check", decision: "non_identity", include: [{ service_token: { token_id: st().serviceTokenId } }] }].map((p, i) => ({ ...p, precedence: i + 1 })),
    }));
    app = { id: a.id, aud: a.aud, host };
    store.save({ accessApps: [app, ...(st().accessApps ?? []).filter((x) => x.host !== host)] });
  }
  s = withAccess(s, teamDomain, app.aud);
  remember();
  say(`  ok  Access application ${app.id}`);

  step("Preparing the private backup bucket");
  if (!bucket) await cf.run("r2", "buckets", "create", "--name", n.bucket);
  store.save({ bucket: n.bucket });
  say(`  ok  ${n.bucket}`);

  step("Building and deploying. The first build downloads T3 Code and Claude Code from npm and takes several minutes");
  const token = JSON.parse(store.read("deploy-token.json")!) as { client_id: string; client_secret: string };
  const vars = {
    DOCKER_DEFAULT_PLATFORM: "linux/amd64",
    CF_ACCESS_CLIENT_ID: token.client_id,
    CF_ACCESS_CLIENT_SECRET: token.client_secret,
    ...(workersSubdomain ? { CLOUDFLARE_WORKERS_SUBDOMAIN: workersSubdomain } : {}),
    ...(domain ? { CF_ACCESS_READINESS_ORIGIN: `https://${domain}` } : {}),
  };
  for (let attempt = 1; ; attempt++) {
    // すでに動いている Worker の住所を変えるときは、--atomic で先に切り替える。既定の出し方は、新しい住所を付ける前に、その住所で確かめようとして必ず止まる
    const w = await cf.worker(n.worker);
    const attached = domain ? w?.references?.domains?.some((d) => d.hostname === domain) : w?.subdomain?.enabled;
    const r = await voidCli(["deploy", "--platform", "cloudflare", ...(st().containerAppId && !attached ? ["--atomic"] : [])], {
      accountId: account.id,
      env: vars,
      // 途中で切られても、送ったイメージを後で消せるように、見えた時に残す
      seen: (out) => {
        const tags = [...new Set([...(st().imageTags ?? []), ...imageTagsIn(out)])];
        if (tags.length !== (st().imageTags ?? []).length) store.save({ imageTags: tags });
      },
    });
    // 失敗しても、Void が書いた記録は残す
    if (existsSync(LOCK)) store.write("void.lock.json", readFileSync(LOCK, "utf8"));
    const c = await cf.containerApp(n.container);
    if (c) store.save({ containerAppId: c.id });
    if (r.code === 0) break;
    const why = retryReason(r.out);
    if (!why || attempt >= 4) throw new Stop("The deploy failed. See the message above. Running `bun run setup` again continues from here.");
    if (why === "stale") {
      say(`\n  Cloudflare still returns an older deployment list. Trying again in 2 minutes (${attempt}/3)`);
      await Bun.sleep(120_000);
    } else {
      say(`\n  ${host} is not reachable from this computer yet. Waiting for DNS and the certificate, up to 35 minutes.`);
      say("  You can also stop here with Ctrl-C and run `bun run setup` again later.");
      if (!(await waitForAddress(host))) throw new Stop(`${host} is still not reachable from this computer. Try \`bun run setup\` again later.`);
    }
  }

  // ---- 5. 外から確かめ、使わなくなったものを片付ける
  step("Checking that nothing is reachable without a login");
  const now = await cf.worker(n.worker);
  if (now?.subdomain?.previews_enabled || now?.subdomain?.enabled !== !domain) throw new Stop("The workers.dev settings are not what was asked for. Open the Worker in the dashboard and check Domains & Routes.");
  const version = (await cf.run<{ id: string }[]>("workers", "versions", "list", "--worker", n.worker).catch(() => []))[0]?.id;
  let safe = false;
  for (let i = 0; i < 5 && !(safe = await checkAccess(s, { version })); i++) {
    if (i === 4) break;
    say("  Not everything was refused yet. Right after a deploy, the address can answer 404 for a short while. Checking again in 20 seconds.");
    await Bun.sleep(20_000);
  }
  if (!safe) throw new Stop("Something answered without a login. Do not add keys yet. `bun run check` repeats this check.");
  // Worker にまだ付いている住所の Access は外さない
  const serving = now.references?.domains?.map((d) => d.hostname) ?? [];
  const extra = serving.filter((h) => h !== domain);
  if (extra.length) say(`  note  ${extra.join(", ")} also points to this Worker. Remove it under Settings > Domains & Routes if you do not use it.`);
  for (const stale of (st().accessApps ?? []).filter((a: AccessApp) => a.host !== host && !serving.includes(a.host))) {
    await cf.get("zero-trust", "access", "applications", "delete", stale.id, "--force");
    store.save({ accessApps: st().accessApps!.filter((a) => a.id !== stale.id) });
  }
  for (const tag of (st().imageTags ?? []).slice(0, -KEEP_IMAGES)) {
    const gone = await cf.get("containers", "images", "delete", `${IMAGE_REPO}:${tag}`, "--force").then(() => true, () => false);
    if (!gone) continue; // 記録に残し、次の setup か teardown で消す
    dropLocalImage(account.id, tag);
    store.save({ imageTags: st().imageTags!.filter((t) => t !== tag) });
  }

  say(`\nDone. Open https://${host}/action and sign in with your email.`);
  say(`Back up ${store.path("master-key")}. Without it, the saved keys and workspace cannot be opened again.`);
  say("To update later: git pull && bun install && bun run setup. To remove everything: bun run teardown.");
});

async function signIn(): Promise<Who> {
  const whoami = () => new Cf().run<Who>("auth", "whoami").catch(() => ({}) as Who);
  let who = await whoami();
  if (!who.authenticated) {
    if (process.env.CLOUDFLARE_API_TOKEN || !process.stdin.isTTY) throw new Stop("Not signed in to Cloudflare. Run `bunx cf auth login` (or set a valid CLOUDFLARE_API_TOKEN).");
    say("  Opening your browser to sign in to Cloudflare");
    await Bun.spawn([join(ROOT, "node_modules", ".bin", "cf"), "auth", "login"], { stdio: ["inherit", "inherit", "inherit"] }).exited;
    who = await whoami();
    if (!who.authenticated) throw new Stop("The Cloudflare sign-in did not finish.");
  }
  return who;
}

/** Void の secret の命令は、.void/project.json に残した出し先を見る */
function selectCloudflare() {
  const f = join(ROOT, ".void", "project.json");
  mkdirSync(join(ROOT, ".void"), { recursive: true });
  writeFileSync(f, JSON.stringify({ ...(existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}), platform: "cloudflare" }));
}

async function hasSecret(cf: Cf, worker: string): Promise<boolean> {
  return ((await cf.get<{ name: string }[]>("workers", "secrets", "list", "--worker", worker)) ?? []).some((x) => x.name === SECRET);
}

/** 作った直後の一覧は遅れることがある */
async function eventually<T>(f: () => Promise<T | null>): Promise<T | null> {
  for (let i = 0; i < 10; i++) {
    const v = await f();
    if (v) return v;
    await Bun.sleep(3000);
  }
  return null;
}

/** ほかで使っている名前を横取りしない */
async function checkDomain(cf: Cf, host: string, ours: boolean) {
  const zones = await cf.run<{ id: string; name: string }[]>("zones", "list", "--account-id", cf.accountId!);
  const zone = zones.filter((z) => host === z.name || host.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
  if (!zone) throw new Stop(`${host} is not inside a zone of this Cloudflare account. Add the domain to Cloudflare first, or leave out --domain to use workers.dev.`);
  if (ours) return;
  const records = await cf.run<{ type: string }[]>("dns", "records", "list", "--zone", zone.id, "--name", host);
  if (records.length) throw new Stop(`${host} already has a DNS record (${records.map((r) => r.type).join(", ")}). Choose a name that is not in use.`);
}
