// main 以外の台のコンテナを開く口。main 以外の id で containerOf を呼ぶのはここだけにする（test/container.test.ts）
import { containerOf } from "./container";
import { isUnitId } from "./fleet";
import { AppError, msg } from "./messages";

export function unitContainer(id: string) {
  if (!isUnitId(id)) throw new AppError(msg("container_id_invalid"));
  return containerOf(id);
}
