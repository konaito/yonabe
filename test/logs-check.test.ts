import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "./files";

const now = Math.floor(Date.now() / 1000) * 1000;
const iso = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");
const line = (at: number, source: unknown) => ({ timestamp: at, source });
const started = { at: now - 60_000, event: "started" };
const saved = { at: now - 30_000, event: "saved", live: true };

function check(status: unknown, events: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "action-logs-check-"));
  const cf = join(dir, "cf");
  writeFileSync(join(dir, "logs.json"), JSON.stringify({ events: { events } }));
  writeFileSync(cf, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat "${dir}/logs.json"\n`);
  chmodSync(cf, 0o755);
  const r = Bun.spawnSync(["bash", join(root, "scripts/logs-check.sh"), "1"], { env: { ...process.env, CF: cf, AC_URL: "http://action.invalid" }, stdin: Buffer.from(JSON.stringify(status)) });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), args: () => readFileSync(join(dir, "args"), "utf8") };
}

test("logs-check.sh は、status の記録が全部 Workers Logs にあれば0で終わり、intercept の行も出す", () => {
  const r = check({ log: [saved, started, { at: now - 7_200_000, event: "stopped" }] }, [
    line(saved.at, { workspace: "saved", live: true }),
    line(started.at, { workspace: "started" }),
    line(started.at - 5_000, { egress: "intercept", container: "main" }),
    line(started.at, "relay: text"),
  ]);
  expect(r.err).toBe("");
  expect([r.code, JSON.parse(r.out)]).toEqual([0, { t: expect.any(String), status: 2, found: 2, missing: [], intercept: [{ at: iso(started.at - 5_000), container: "main" }] }]);
  expect(r.args()).toStartWith("o11y\ntelemetry\nquery\n--body\n");
});

test("logs-check.sh は、届いていない行を missing に出して4で終わる。同じ名前の別の時刻の行を、届いたと読まない", () => {
  const r = check({ log: [saved, started] }, [line(saved.at, { workspace: "saved" }), line(started.at - 600_000, { workspace: "started" })]);
  expect([r.code, JSON.parse(r.out)]).toMatchObject([4, { status: 2, found: 1, missing: [{ at: iso(started.at), event: "started" }], intercept: [] }]);
});

test("logs-check.sh は、読めない入力と、切り捨てられたかもしれない結果を、届いていないと読まない", () => {
  expect(check({ error: "login" }, []).code).toBe(1);
  expect(check({ log: [started] }, Array.from({ length: 1000 }, () => line(now, {}))).code).toBe(1);
});
