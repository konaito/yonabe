// t3 の画面の <head> の先頭に、同期で足すスクリプト。t3 が fetch と WebSocket を使い始める前に包む。
// ページの中に直に書くので、export と、HTML を閉じる文字列を書かない（lib/routing.ts、test/routing.test.ts）

/** @typedef {{ env: string, named: boolean, form: string, query: string, header: string, cookie: string, store: string }} Pin */

/**
 * @param {Window & typeof globalThis} w
 * @param {Pin} on
 */
function pinEnvironment(w, on) {
  const { location, document } = w;
  const reloaded = `${on.store}-reloaded`;

  /** @param {string} env */
  const setCookie = (env) => {
    document.cookie = `${on.cookie}=${env}; Path=/; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
  };

  const entry = () => `${on.store}:${location.pathname}`;
  const wentBack = () => w.performance.getEntriesByType("navigation").some((e) => /** @type {PerformanceNavigationTiming} */ (e).type === "back_forward");

  function claim() {
    try {
      setCookie(on.env);
      w.sessionStorage.setItem(on.store, on.env);
      w.sessionStorage.removeItem(reloaded);
    } catch {}
  }

  function reloadForThisTab() {
    try {
      const mine = (wentBack() && w.sessionStorage.getItem(entry())) || w.sessionStorage.getItem(on.store);
      if (on.named || mine === on.env || !mine || !new RegExp(on.form).test(mine) || w.sessionStorage.getItem(reloaded)) return false;
      w.sessionStorage.setItem(reloaded, "1");
      if (w.sessionStorage.getItem(reloaded) !== "1") return false;
      setCookie(mine);
    } catch {
      return false;
    }
    // WebKit は、読み込み直しの応答を待つ間も、いまの画面の残りのスクリプトを動かす。Chrome は動かさない
    const stop = document.createElement("meta");
    stop.httpEquiv = "Content-Security-Policy";
    stop.content = "script-src 'none'";
    document.head.append(stop);
    location.reload();
    return true;
  }

  /** 枠の中で作った Request は instanceof で見分けられない @param {any} v @returns {v is Request} */
  const isRequest = (v) => typeof v?.url === "string";
  /** @param {any} input */
  function resolve(input) {
    try {
      return new URL(isRequest(input) ? input.url : input, document.baseURI);
    } catch {
      return null;
    }
  }

  if (reloadForThisTab()) return;
  claim();
  w.addEventListener("focus", claim);
  w.addEventListener("pageshow", (e) => {
    if (e.persisted) claim();
  });
  // 「戻る」で開く画面は、このタブで最後に開いたコンテナのものとは限らない
  w.addEventListener("pagehide", () => {
    try {
      if (!location.pathname.includes(on.env)) w.sessionStorage.setItem(entry(), on.env);
    } catch {}
  });

  const nativeFetch = w.fetch;
  w.fetch = async (...args) => {
    if (resolve(args[0])?.origin !== location.origin) return nativeFetch.apply(w, args);
    const [input, init] = isRequest(args[1]) ? [new w.Request(args[0], args[1])] : args;
    const request = isRequest(input) ? input : null;
    const headers = new w.Headers(init?.headers ?? request?.headers);
    headers.set(on.header, on.env);
    // Request に init を足すと、Request の referrer と referrerPolicy は既定に戻る（Fetch の仕様）
    const given = init ?? (request && { referrer: request.referrer, referrerPolicy: request.referrerPolicy });
    return nativeFetch.call(w, input, { ...given, headers });
  };

  const { open } = w.XMLHttpRequest.prototype;
  w.XMLHttpRequest.prototype.open = /** @this {XMLHttpRequest} @param {any[]} args */ function (...args) {
    Reflect.apply(open, this, args);
    if (resolve(args[1])?.origin === location.origin) this.setRequestHeader(on.header, on.env);
  };

  w.WebSocket = new Proxy(w.WebSocket, {
    construct(target, [url, ...rest], newTarget) {
      const to = resolve(url);
      if (to?.host !== location.host) return Reflect.construct(target, [url, ...rest], newTarget);
      to.search += `${to.search ? "&" : "?"}${on.query}=${on.env}`;
      return Reflect.construct(target, [to.href, ...rest], newTarget);
    },
  });
}
