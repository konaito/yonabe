// 決まった命令の run を、移す前の道（製品の名前が Yonabe だったときの道）にだけファイルがある repo で通す（#113）
import { expect, test } from "bun:test";
import { api, boxOf, endTask, github, MIN, reset, run, until } from "./cluster";

const OLD = ".yonabe/tasks.json";
const file = (argv: string[]) => JSON.stringify({ tasks: { report: { command: argv, timeoutMinutes: 5 } } });
const ask = (task: string) => api.createRun({ repo: "octo/app", task, source: "scheduler" }, "t_1", null);
const launched = async (id: string) => {
  await until("the command starts", () => run(id).state === "running" && boxOf(run(id).container ?? "main").tasks[id] !== undefined);
  return boxOf(run(id).container ?? "main").tasks[id]!;
};

test("新しい道にファイルが無ければ、古い道のファイルの命令を走らせる", async () => {
  await reset({ MAX_CONTAINERS: "3" });
  github.files[OLD] = file(["echo", "old"]);
  const r = await ask("report");
  expect(r.status).toBe(202);
  const t = await launched(r.run!.id);
  expect(t.launch.argv).toEqual(["echo", "old"]);
  endTask(t, { exitCode: 0, tail: "" });
  await until("the run ends", () => run(r.run!.id).state === "done", 30 * MIN);
});

test("両方にあれば、新しい道のファイルだけを使う。新しい道のファイルが決まりに合わなければ、古い道へ落とさずに断る", async () => {
  await reset({ MAX_CONTAINERS: "3" });
  github.files[OLD] = file(["echo", "old"]);
  github.tasksFile = file(["echo", "new"]);
  const r = await ask("report");
  expect(r.status).toBe(202);
  const t = await launched(r.run!.id);
  expect(t.launch.argv).toEqual(["echo", "new"]);
  endTask(t, { exitCode: 0, tail: "" });
  await until("the run ends", () => run(r.run!.id).state === "done", 30 * MIN);

  github.tasksFile = "{";
  expect(await ask("report")).toMatchObject({ status: 400, error: { code: "task_invalid", args: { file: ".action/tasks.json" } } });
});

test("断りの文には、読んだ道を書く", async () => {
  await reset({ MAX_CONTAINERS: "3" });
  expect(await ask("report")).toMatchObject({ status: 400, error: { code: "task_invalid", args: { file: ".action/tasks.json", reason: "the file does not exist" } } });
  github.files[OLD] = file(["echo", "old"]);
  expect(await ask("nightly")).toMatchObject({ status: 400, error: { code: "task_not_found", args: { file: OLD } } });
  github.files[OLD] = "{";
  expect(await ask("report")).toMatchObject({ status: 400, error: { code: "task_invalid", args: { file: OLD } } });
});
