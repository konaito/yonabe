// 導入ごとに違う値（action.config.json）を読み、Void の設定に直す。値の例は action.config.example.json。
// このファイルに特定の人の値を書かない（test/no-private-values.test.ts が見る）
import type { defineConfig } from "void/config";
import { MIN_CONTAINERS } from "./limits";

export type Settings = {
  /** Worker の名前。R2 とコンテナの名前の元にもなる。導入した後に変えると、別の導入になる */
  name: string;
  accountId?: string;
  /** 独自ドメイン。無ければ workers.dev に出す */
  domain?: string;
  /** アカウントの workers.dev の名前（<これ>.workers.dev）。独自ドメインのときも、閉じていることを確かめるのに使う */
  workersSubdomain?: string;
  /** Cloudflare Access の値。これが無い間は、公開先を1つも持たない */
  /** runsAud は、/api/runs だけを守る Access アプリ（サービストークン用）の AUD。無ければ /api/runs は人のログインでだけ届く */
  /** mcpAud は、/api/mcp だけを守る Access アプリ（Managed OAuth）の AUD。無ければ /api/mcp は閉じている */
  access?: { teamDomain: string; aud: string; runsAud?: string; mcpAud?: string };
  limits?: { monthlyHours?: number; sessionHours?: number; idleMinutes?: number; parallelRuns?: number; runMinutes?: number; containers?: number };
  instanceType?: string;
  /** true にして出すと、起動を断り、動いているコンテナも止める */
  disabled?: boolean;
  /** 既定と違う名前を使うときだけ書く */
  names?: { bucket?: string; container?: string; sandboxClass?: string };
};

const KEYS = ["name", "accountId", "domain", "workersSubdomain", "access", "limits", "instanceType", "disabled", "names"];
export const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
export const AUD = /^[0-9a-f]{64}$/;
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const INSTANCE_TYPES = ["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"];

/** 間違った値は、黙って既定に戻さずに止める */
export function parseSettings(input: unknown): Settings {
  const fail = (what: string): never => {
    throw new Error(`action.config.json: ${what}`);
  };
  if (typeof input !== "object" || input === null || Array.isArray(input)) return fail("must be a JSON object");
  const s = input as Settings;
  for (const k of Object.keys(s)) if (!KEYS.includes(k)) fail(`unknown key "${k}"`);
  if (typeof s.name !== "string" || !/^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/.test(s.name)) fail("name must be 1-40 lowercase letters, digits or hyphens, starting with a letter");
  if (s.accountId !== undefined && !/^[0-9a-f]{32}$/.test(s.accountId)) fail("accountId must be 32 hex characters");
  if (s.domain !== undefined && (!HOST.test(s.domain) || s.domain.endsWith(".workers.dev"))) fail("domain must be a hostname in one of your Cloudflare zones (leave it out to use workers.dev)");
  if (s.workersSubdomain !== undefined && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(s.workersSubdomain)) fail("workersSubdomain must be the part before .workers.dev");
  if (s.access !== undefined) {
    if (!TEAM_DOMAIN.test(s.access.teamDomain)) fail("access.teamDomain must look like https://<team>.cloudflareaccess.com");
    if (!AUD.test(s.access.aud)) fail("access.aud must be 64 hex characters");
    for (const k of Object.keys(s.access)) if (!["teamDomain", "aud", "runsAud", "mcpAud"].includes(k)) fail(`unknown key "access.${k}"`);
    if (s.access.runsAud !== undefined && (!AUD.test(s.access.runsAud) || s.access.runsAud === s.access.aud)) fail("access.runsAud must be 64 hex characters and differ from access.aud");
    if (s.access.mcpAud !== undefined && (!AUD.test(s.access.mcpAud) || s.access.mcpAud === s.access.aud || s.access.mcpAud === s.access.runsAud)) fail("access.mcpAud must be 64 hex characters and differ from access.aud and access.runsAud");
  }
  for (const [k, v] of Object.entries(s.limits ?? {})) {
    if (!["monthlyHours", "sessionHours", "idleMinutes", "parallelRuns", "runMinutes", "containers"].includes(k)) fail(`unknown key "limits.${k}"`);
    if (typeof v !== "number" || !(v > 0)) fail(`limits.${k} must be a number above 0`);
    if (k === "parallelRuns" && (!Number.isInteger(v) || v > 4)) fail("limits.parallelRuns must be an integer from 1 to 4");
    if (k === "containers" && (!Number.isInteger(v) || v < MIN_CONTAINERS))
      fail(`limits.containers must be an integer of ${MIN_CONTAINERS} or more. One container is kept for the page, and every API run and every session started from a chat gets a container of its own, so everything can no longer share one. Remove limits.containers to use the default (${MIN_CONTAINERS}), or set a larger number. limits.monthlyHours still caps the total of all containers`);
  }
  if (s.instanceType !== undefined && !INSTANCE_TYPES.includes(s.instanceType)) fail(`instanceType must be one of ${INSTANCE_TYPES.join(", ")}`);
  if (s.disabled !== undefined && typeof s.disabled !== "boolean") fail("disabled must be true or false");
  for (const k of Object.keys(s.names ?? {})) if (!["bucket", "container", "sandboxClass"].includes(k)) fail(`unknown key "names.${k}"`);
  return s;
}

export const namesOf = (s: Settings) => ({
  worker: s.name,
  bucket: s.names?.bucket ?? `${s.name}-storage`,
  container: s.names?.container ?? s.name,
  sandboxClass: s.names?.sandboxClass ?? "ActionSandbox",
});

/** 開く URL のホスト名。まだ決まらなければ null */
export const hostOf = (s: Settings) => s.domain ?? (s.workersSubdomain ? `${s.name}.${s.workersSubdomain}.workers.dev` : null);

/** Access の値がそろうまでは、workers.dev にも独自ドメインにも出さない。プレビューの URL は、いつも出さない */
export function voidConfig(s: Settings): Parameters<typeof defineConfig>[0] {
  const n = namesOf(s);
  const open = s.access !== undefined;
  return {
    cloudflare: {
      name: n.worker,
      ...(s.accountId ? { account_id: s.accountId } : {}),
      workers_dev: open && !s.domain,
      preview_urls: false,
      ...(open && s.domain ? { routes: [{ pattern: s.domain, custom_domain: true }] } : {}),
      r2_buckets: [{ binding: "STORAGE", bucket_name: n.bucket }],
      observability: { enabled: true },
    },
    worker: {
      compatibility_date: "2026-12-01",
      compatibility_flags: ["nodejs_compat"],
      vars: {
        // Access アプリの値。秘密ではない。空なら middleware が全部を断る
        CF_ACCESS_TEAM_DOMAIN: s.access?.teamDomain ?? "",
        CF_ACCESS_AUD: s.access?.aud ?? "",
        CF_ACCESS_RUNS_AUD: s.access?.runsAud ?? "",
        CF_ACCESS_MCP_AUD: s.access?.mcpAud ?? "",
        // 費用の歯止め（lib/limits.ts）
        MAX_CONTAINER_HOURS_PER_MONTH: String(s.limits?.monthlyHours ?? 40),
        MAX_SESSION_HOURS: String(s.limits?.sessionHours ?? 6),
        IDLE_MINUTES: String(s.limits?.idleMinutes ?? 15),
        MAX_PARALLEL_RUNS: String(s.limits?.parallelRuns ?? 2),
        MAX_RUN_MINUTES: String(s.limits?.runMinutes ?? 30),
        MAX_CONTAINERS: String(s.limits?.containers ?? MIN_CONTAINERS),
        // 画面に出す大きさ。起動のときには選べない（Void の生成するクラスに固定される）
        INSTANCE_TYPE: s.instanceType ?? "standard-1",
        // "1" なら、起動を断り、動いているコンテナも次の alarm で止める
        AGENT_CLOUD_DISABLED: s.disabled ? "1" : "0",
      },
    },
    // 名前は必ず専用にする。Void の既定の名前は、同じアカウントのほかの Void アプリとぶつかる
    sandbox: {
      image: "./container/Dockerfile",
      containerName: n.container,
      className: n.sandboxClass,
      instanceType: (s.instanceType ?? "standard-1") as "standard-1",
    },
    routing: {
      alwaysUseHttps: true,
      headers: { "/*": ["X-Robots-Tag: noindex, nofollow"] },
    },
  };
}
