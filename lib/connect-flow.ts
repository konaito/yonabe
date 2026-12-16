// 「つなぐ」を押したブラウザと、サービスから戻ってきたブラウザが同じかを、Cookie で確かめる。
// 同じでないと、ほかの人に送った同意の URL から、その人のアカウントがこの Yonabe につながる
import { isBrowserId, newBrowserId, PENDING_MS } from "./mcp-sign-in";

const COOKIE = "yonabe-connect";
export const callbackUrl = (request: string) => new URL("/yonabe/oauth/callback", request).href;

export function browserOf(cookies: string | null | undefined): string | null {
  const v = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(cookies ?? "")?.[1];
  return isBrowserId(v) ? v : null;
}

/** 2つのタブで同時につないでも、前のタブの控えが外れないように、今の値があれば使い続ける */
export function browserCookie(request: string, cookies: string | null | undefined): { id: string; header: string } {
  const id = browserOf(cookies) ?? newBrowserId();
  const secure = new URL(request).protocol === "https:" ? "; Secure" : "";
  return { id, header: `${COOKIE}=${id}; Path=/yonabe; HttpOnly; SameSite=Lax; Max-Age=${PENDING_MS / 1000}${secure}` };
}
