// bun run teardown   bun run setup が作ったものを、全部消す。消すのは state.json に ID が載っているものだけ。途中で止まったら、もう一度流す
//   --name <名前>   action.config.json が無いとき（clone し直したときなど）に使う
//   --plan          何を消すかを出すだけ
//   --yes           名前を打つ確認を飛ばす
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { ask, Cf, CONFIG, configCopy, dropLocalImage, flags, IMAGE_REPO, LOCK, main, readSettings, say, stateDir, step, Stop, Store, type State } from "./install-lib";
import { namesOf, parseSettings } from "../lib/settings";

await main(async () => {
  const { value, bool } = flags(process.argv.slice(2), { value: ["--name"], bool: ["--plan", "--yes"] });
  const s = readSettings();
  const name = value["--name"] ?? s?.name;
  if (!name) throw new Stop("Which installation? Pass --name <name>.");
  const file = `${stateDir(name)}/state.json`;
  if (!existsSync(file)) throw new Stop(`${file} does not exist, so it is unknown what setup created. Nothing was deleted.`);
  const store = new Store(name, ((await Bun.file(file).json()) as State).accountId);
  const cf = new Cf(store.state.accountId);
  const st = () => store.state;
  // デプロイの途中で切られると、コンテナの ID だけ記録に無い。Worker を作った後に同じ名前でできたものは setup のもの（先にあれば setup が断っている）
  if (st().workerId && !st().containerAppId) {
    const copy = configCopy(store.dir);
    const app = await cf.containerApp(namesOf(existsSync(copy) ? parseSettings(JSON.parse(readFileSync(copy, "utf8"))) : { name }).container);
    if (app) store.save({ containerAppId: app.id });
  }

  step(`These were created by setup and will be deleted from account ${st().accountId}`);
  if (st().workerId) say(`  Worker "${name}" (${st().workerId}), its address, its Durable Objects, the saved keys`);
  if (st().containerAppId) say(`  container application ${st().containerAppId}; anything running in it stops`);
  for (const t of st().imageTags ?? []) say(`  container image ${IMAGE_REPO}:${t}`);
  if (st().bucket) say(`  R2 bucket "${st().bucket}" and every backup in it`);
  for (const a of st().accessApps ?? []) say(`  Access application for ${a.host} (${a.id})`);
  if (st().serviceTokenId) say(`  Access service token ${st().serviceTokenId}`);
  say(`  files: ${store.dir}, ${basename(CONFIG)}, void.lock.json`);
  say("\n  The workspace cannot be recovered afterwards. Push any work you want to keep to a Git remote first.");
  if (bool.has("--plan")) return say("\nNothing was deleted (--plan).");
  if (!bool.has("--yes") && (await ask(`\nType "${name}" to delete all of this`)) !== name) throw new Stop("Nothing was deleted.");

  // 先に Worker を消す。Access を先に外すと、その間は Worker だけで守ることになる
  if (st().workerId) {
    step("Deleting the Worker");
    const w = await cf.worker(name);
    if (w && w.id !== st().workerId) throw new Stop(`The Worker "${name}" is now ${w.id}, not the one setup created. Nothing was deleted.`);
    if (w) await cf.run("workers", "delete", w.id, "--delete-with-references", "--force");
    store.save({ workerId: undefined });
  }
  if (st().containerAppId) {
    step("Deleting the container application and its images");
    await cf.get("containers", "applications", "delete", st().containerAppId!, "--force");
    store.save({ containerAppId: undefined });
  }
  for (const t of st().imageTags ?? []) {
    // --filter は先頭の ^ で空になるので使わない。絞らずに取り、自分のタグだけを見る
    const listed = async () => (await cf.run<{ name: string; tags: string[] }[]>("containers", "images", "list")).some((r) => r.name === IMAGE_REPO && r.tags.includes(t));
    if (await listed()) await cf.run("containers", "images", "delete", `${IMAGE_REPO}:${t}`, "--force");
    for (let i = 0; await listed(); i++) {
      if (i >= 5) throw new Stop(`The container image ${IMAGE_REPO}:${t} is still listed. Run \`bun run teardown\` again in a few minutes.`);
      await Bun.sleep(5000);
    }
    dropLocalImage(st().accountId, t);
    store.save({ imageTags: st().imageTags!.filter((x) => x !== t) });
  }
  if (st().bucket) {
    step("Deleting the bucket");
    const b = st().bucket!;
    if (await cf.get("r2", "buckets", "get", b)) {
      for (let round = 0; ; round++) {
        if (round >= 100) throw new Stop(`The bucket "${b}" is still not empty. Run \`bun run teardown\` again.`);
        const keys = (await cf.run<{ key: string }[]>("r2", "objects", "list", "--bucket-name", b)).map((o) => o.key);
        if (!keys.length) break;
        await cf.run("r2", "objects", "bulk-delete", "--bucket-name", b, "--force", "--body", JSON.stringify(keys));
      }
      await cf.run("r2", "buckets", "delete", b, "--force");
    }
    store.save({ bucket: undefined });
  }
  step("Deleting the Access application and service token");
  for (const a of st().accessApps ?? []) {
    await cf.get("zero-trust", "access", "applications", "delete", a.id, "--force");
    store.save({ accessApps: st().accessApps!.filter((x) => x.id !== a.id) });
  }
  if (st().serviceTokenId) {
    await cf.get("zero-trust", "access", "service-tokens", "delete", st().serviceTokenId!, "--force");
    store.save({ serviceTokenId: undefined });
  }

  store.destroy();
  if (s?.name === name) for (const f of [CONFIG, LOCK]) rmSync(f, { force: true });
  say("\nDone. The Workers Paid plan, the Zero Trust team and the One-time PIN login method belong to your account and were left as they are.");
});
