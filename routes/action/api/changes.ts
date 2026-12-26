// 設定のチャットが出した、承認を待つ変更の案の一覧（docs/11-settings-chat.md）。決めるのは /action/changes/<id> の画面だけ
import { defineHandler } from "void";
import { workspace } from "../../../durable-objects/workspace";

export const GET = defineHandler(async (c) => {
  c.header("cache-control", "no-store");
  return c.json({ changes: await workspace().settingsChanges() });
});
