// t3 のサーバーの設定（~/.t3/userdata/settings.json）に Yonabe の既定を書くスクリプト。コンテナの中で node -e で動かす（lib/container.ts）。
// 書くのは2つ。既定のモデルと、Codex と Antigravity を止めておく設定（docs/09）。
// 会話の台では、欄が無いときに main の有効の値（台帳の t3Providers）を書く（#63、docs/10）。
// 2つはイメージに焼いてあるが、t3 は有効な provider を起動のたびに調べ、Codex は plugins の写しを約110MB取ってくる。
// 使わない人の起動に何も足さないよう、欄が無いときだけ止める。使う人は t3 の設定の Providers で有効にし、その値は上書きしない。
// 本文は環境変数で渡し、引数に入れない。失敗したときのエラーの文（lib/container.ts の run）に本文が丸ごと載るため。
// 退避の無い最初の起動では、t3 が起きる前で ~/.t3/userdata がまだ無いので、ディレクトリから作る。
// test/t3-settings.test.ts で、手元の node で同じ呼び方をして確かめる
export const T3_DEFAULTS_ARGV = ["node", "-e", "eval(process.env.YONABE_T3_DEFAULTS_SCRIPT)"];
export const T3_SETTINGS = "/home/node/.t3/userdata/settings.json";
export const T3_DEFAULTS_SCRIPT = `
const fs = require("fs");
const [file, model, prev, given] = process.argv.slice(1);
let main = {};
try { const g = JSON.parse(given || "{}"); if (g && typeof g === "object" && !Array.isArray(g)) main = g; } catch {}
let s = {};
try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
const c = s.defaultModelSelection;
const current = c ? (c.instanceId === "claudeAgent" ? c.model : c.instanceId + "/" + c.model) : null;
const written = c == null || (prev !== "" && current === prev);
if (written) s.defaultModelSelection = { instanceId: "claudeAgent", model };
const p = s.providerInstances ?? {};
const missing = ["codex", "antigravity"].filter((id) => p[id] == null);
const enabled = missing.filter((id) => main[id] === true);
const disabled = missing.filter((id) => main[id] !== true);
for (const id of missing) p[id] = { driver: id, enabled: main[id] === true };
if (missing.length) s.providerInstances = p;
if (written || missing.length) {
  fs.mkdirSync(require("path").dirname(file), { recursive: true });
  fs.writeFileSync(file + ".yonabe", JSON.stringify(s, null, 2) + "\\n");
  fs.renameSync(file + ".yonabe", file);
}
console.log(JSON.stringify({ written, current: written ? model : current, disabled, ...(enabled.length ? { enabled } : {}) }));
`;

/**
 * main の Providers のうち、Codex と Antigravity が有効かだけを出す。ほかの欄は読み出さない（#63）。
 * 決め方は t3 v0.1.16 の resolveProviderInstanceEnabled と isUnconfiguredDefaultInstanceEnabled に合わせる。t3 は既定の値を省いて書く
 */
export const T3_PROVIDERS_ARGV = ["node", "-e", "eval(process.env.YONABE_T3_PROVIDERS_SCRIPT)"];
export const T3_PROVIDERS_SCRIPT = `
const fs = require("fs");
let p = {};
try { p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).providerInstances ?? {}; } catch (e) { if (e.code !== "ENOENT") throw e; }
const OFF_BY_DEFAULT = ["cursor", "fx", "kiro", "muse", "pi", "opencode", "antigravity"];
const flag = (c) => (c && typeof c === "object" && !Array.isArray(c) && typeof c.enabled === "boolean" ? c.enabled : undefined);
const on = (id) => {
  const e = p[id];
  if (e == null) return id === "codex";
  if (e.driver === "grok") return false;
  const c = flag(e.config);
  if (e.enabled === false || c === false) return false;
  return e.enabled ?? c ?? !OFF_BY_DEFAULT.includes(e.driver ?? id);
};
console.log(JSON.stringify({ codex: on("codex") === true, antigravity: on("antigravity") === true }));
`;
export type T3Providers = { codex: boolean; antigravity: boolean };
export const isT3Providers = (v: unknown): v is T3Providers =>
  typeof v === "object" && v !== null && typeof (v as T3Providers).codex === "boolean" && typeof (v as T3Providers).antigravity === "boolean";
