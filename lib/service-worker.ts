// コンテナが返した台本を Service Worker として登録させると、コンテナを止めた後もブラウザに残り、同じ origin の全部の画面の読み込みに割り込める。
// t3 は Service Worker を登録しない（0.1.16 の画面に serviceWorker.register が無い）。台本の要求には、コンテナへ流さずに自分を消す台本を返す。
// ブラウザは登録と更新の確かめのとき、Service Worker を通さずに台本を取りに来るので、前に登録されたものも次の更新で入れ替わって消える

export const isServiceWorkerScript = (req: Request) => req.headers.get("service-worker") === "script" || req.headers.get("sec-fetch-dest") === "serviceworker";

// Cache Storage は origin に1つで、t3 も画面から使う（取り直せるアイコンの控え）。登録した台本が仕込んだ中身と見分けられないので全部消す。localStorage は消さない
export const SERVICE_WORKER_REMOVAL = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))).catch(() => {}).then(() => self.registration.unregister())));
`;

export function serviceWorkerRemoval(): Response {
  return new Response(SERVICE_WORKER_REMOVAL, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-store",
      // 更新の確かめは、前の登録の scope がこの値に収まらないと失敗し、前の登録が残る
      "service-worker-allowed": "/",
      "x-content-type-options": "nosniff",
    },
  });
}
