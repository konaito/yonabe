// t3 のサーバーの設定（~/.t3/userdata/settings.json）に Yonabe の既定を書くスクリプト。コンテナの中で node -e で動かす（lib/container.ts）。
// 書くのは2つ。既定のモデルと、Codex と Antigravity を止めておく設定（docs/09）。
// 2つはイメージに焼いてあるが、t3 は有効な provider を起動のたびに調べ、Codex は plugins の写しを約110MB取ってくる。
// 使わない人の起動に何も足さないよう、欄が無いときだけ止める。使う人は t3 の設定の Providers で有効にし、その値は上書きしない。
// 本文は環境変数で渡し、引数に入れない。失敗したときのエラーの文（lib/container.ts の run）に本文が丸ごと載るため。
// 退避の無い最初の起動では、t3 が起きる前で ~/.t3/userdata がまだ無いので、ディレクトリから作る。
// test/t3-settings.test.ts で、手元の node で同じ呼び方をして確かめる
export const T3_DEFAULTS_ARGV = ["node", "-e", "eval(process.env.YONABE_T3_DEFAULTS_SCRIPT)"];
export const T3_SETTINGS = "/home/node/.t3/userdata/settings.json";
export const T3_DEFAULTS_SCRIPT = `
const fs = require("fs");
const [file, model, prev] = process.argv.slice(1);
let s = {};
try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code !== "ENOENT") throw e; }
const c = s.defaultModelSelection;
const current = c ? (c.instanceId === "claudeAgent" ? c.model : c.instanceId + "/" + c.model) : null;
const written = c == null || (prev !== "" && current === prev);
if (written) s.defaultModelSelection = { instanceId: "claudeAgent", model };
const p = s.providerInstances ?? {};
const disabled = ["codex", "antigravity"].filter((id) => p[id] == null);
for (const id of disabled) p[id] = { driver: id, enabled: false };
if (disabled.length) s.providerInstances = p;
if (written || disabled.length) {
  fs.mkdirSync(require("path").dirname(file), { recursive: true });
  fs.writeFileSync(file + ".yonabe", JSON.stringify(s, null, 2) + "\\n");
  fs.renameSync(file + ".yonabe", file);
}
console.log(JSON.stringify({ written, current: written ? model : current, disabled }));
`;
