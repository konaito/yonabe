// Service Worker の台本の要求は、どの道でも、コンテナの状態を見る前に答える。止まったコンテナの 503 では更新の確かめが失敗し、前の登録が残る
import { defineMiddleware } from "void";
import { isServiceWorkerScript, serviceWorkerRemoval } from "../lib/service-worker";

export default defineMiddleware(async (c, next) => {
  if (isServiceWorkerScript(c.req.raw)) return serviceWorkerRemoval();
  await next();
});
