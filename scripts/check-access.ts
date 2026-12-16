// bun run check [--version <版の ID>]   ログインしていない要求が、中身に届かないことを確かめる
import { checkAccess, flags, main, readSettings, Stop } from "./install-lib";

await main(async () => {
  const { value } = flags(process.argv.slice(2), { value: ["--version"] });
  const s = readSettings();
  if (!s) throw new Stop("yonabe.config.json is missing. Run `bun run setup` first.");
  if (!(await checkAccess(s, { version: value["--version"] }))) throw new Stop("Something answered without a login. Treat the address as public until this is fixed.");
});
