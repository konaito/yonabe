import { defineEnv, string } from "void/env";

export default defineEnv({
  /** 預かる鍵と退避の鍵を包む、base64 の32バイト。bun run setup が作り、控えを ~/.config/action/<名前>/master-key に置く。失うと、保存した鍵と退避は戻せない */
  AGENT_CLOUD_SECRET: string(),
});
