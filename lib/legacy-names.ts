// 製品の名前が Yonabe だったときの名前を、外すと決めるまで受ける（#113）。
// 古い名前を置いてよい場所は、このファイルと、test/legacy-names.test.ts の一覧にある場所だけである

const OLD_BASE = "/yonabe";
const BASE = "/action";
const CALLBACK = "/oauth/callback";

const LEGACY_TASKS_FILE = ".yonabe/tasks.json";
/** 前の版のコンテナが読む環境変数の接頭辞。予約から外すと、動いているコンテナの変数を repo の環境変数で上書きできる */
export const LEGACY_RESERVED_PREFIX = "YONABE_";
export const LEGACY_CONFIG = "yonabe.config.json";
export const LEGACY_STATE_DIR = "yonabe";
const LEGACY_SANDBOX_CLASS = "YonabeSandbox";

/** 新しい名前の物があればそれを、無くて古い名前の物があれば古い方を使う。どちらも無ければ新しい名前で作る */
export const newOrLegacy = <T>(fresh: T, legacy: T, exists: (x: T) => boolean): T => (exists(fresh) || !exists(legacy) ? fresh : legacy);

/**
 * setup が設定に書く Durable Object のクラス名。前の版の setup はクラス名を設定に書かなかったので、
 * Worker がもうあって設定に名前が無い導入は、前の既定で入れた導入である。前の既定を書いて、既定が変わってもクラスを変えない。
 * Void は、クラスの改名と削除の移行を出さない
 */
export const sandboxClassToKeep = (written: string | undefined, installed: boolean, fresh: string): string => written ?? (installed ? LEGACY_SANDBOX_CLASS : fresh);

/** 古い道なら、新しい道での同じ場所。古い道でなければ null */
export function renamedPath(pathname: string): string | null {
  if (pathname === OLD_BASE) return BASE;
  return pathname.startsWith(`${OLD_BASE}/`) ? BASE + pathname.slice(OLD_BASE.length) : null;
}

const isPage = (pathname: string) => pathname === BASE || pathname.startsWith(`${BASE}/links/`);

/**
 * 古い道への要求の扱い。画面を開く GET は、ブラウザの住所ごと新しい道へ移す。
 * 開いたままの画面の fetch と POST、OAuth の戻りは移さず、同じ要求のまま新しい道の handler に渡す。
 * OAuth の戻りを移すと、Path が古い道の Cookie が届かず、同意を始めたブラウザだと確かめられない
 */
export function legacyRoute(req: Request): { to: string; move: boolean } | null {
  const url = new URL(req.url);
  const to = renamedPath(url.pathname);
  if (to === null) return null;
  return req.method === "GET" && isPage(to) ? { to: to + url.search, move: true } : { to, move: false };
}

/** 古い戻り先で始めた同意は、古い戻り先のまま終える。サービスは、同意のときと同じ redirect_uri でないとトークンを渡さない */
export function legacyCallbackUrl(requested: URL | null): string | null {
  return requested && requested.pathname === OLD_BASE + CALLBACK ? new URL(OLD_BASE + CALLBACK, requested).href : null;
}

/**
 * 使う側の repo の、決まった命令のファイル。新しい道にファイルが無いときだけ、移す前の道を読む。
 * 新しい道のファイルが読めないときと、決まりに合わないときは、古い道へ落とさない。直したつもりの新しいファイルでなく、古いファイルの命令が走るため
 */
export async function tasksFileOrLegacy(file: string, read: (path: string) => Promise<string | null>): Promise<{ file: string; text: string | null }> {
  const text = await read(file);
  if (text !== null) return { file, text };
  const old = await read(LEGACY_TASKS_FILE);
  return old === null ? { file, text: null } : { file: LEGACY_TASKS_FILE, text: old };
}
