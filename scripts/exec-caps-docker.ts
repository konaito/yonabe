// exec-caps-check.ts が docker を呼ぶ層。docker の失敗と、コンテナの中の命令の失敗を分ける（#111）。
// docker exec は、コンテナに届かなかったときも、中の命令が1で終わったときも、同じ終了コード1を返す。
// 中の命令の前後に目印を標準エラーへ出させ、目印の有無で、始まる前の失敗、途中で切れた、中の命令の失敗を見分ける。
import { randomBytes } from "node:crypto";

/** 確かめを終えられなかった。確かめた期待が外れた失敗とは別に数える */
export class Unverified extends Error {}
/** コンテナの中で始まった台本が、0以外で終わった */
export class ScriptFailed extends Error {}

export const EXIT = { pass: 0, fail: 1, unverified: 3 } as const;
export const exitCodeOf = (n: { failed: number; unverified: number }) => (n.failed ? EXIT.fail : n.unverified ? EXIT.unverified : EXIT.pass);

export type Ran = { code: number | null; out: string; err: string };
type Options = { bin?: string; waits?: number[]; note?: (text: string) => void };

const tail = (text: string, n: number) => text.trim().slice(-n) || "エラー文なし";

export function dockerOf(o: Options = {}) {
  const bin = o.bin ?? "docker";
  const waits = o.waits ?? [2000, 5000];
  const note = o.note ?? ((text: string) => console.log(text));
  const mark = `exec-caps-${randomBytes(6).toString("hex")}`;
  const startLine = `${mark}:start`;
  const wrap = `echo ${startLine} >&2; sh -eu; c=$?; printf '\\n%s\\n' "${mark}:done:$c" >&2; exit $c`;

  const raw = (args: string[], stdin?: string): Ran => {
    const r = Bun.spawnSync([bin, ...args], { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
  };

  const must = (r: Ran, what: string) => {
    if (r.code !== 0) throw new Unverified(`${what}（docker の終了コード ${r.code}）: ${tail(r.err, 600)}`);
    return r.out;
  };

  /** コンテナの中で sh の台本を流す。始まる前に失敗したときだけ、waits の回数までやり直す。始まった台本は、冪等と限らないのでやり直さない */
  const sh = (opts: string[], container: string, prefix: string[], script: string) => {
    const what = script.trim().split("\n")[0].slice(0, 100);
    for (let n = 0; ; n++) {
      const r = raw(["exec", "-i", ...opts, container, ...prefix, "sh", "-c", wrap], script);
      const done = r.err.match(new RegExp(`${mark}:done:(\\d+)`));
      const err = r.err
        .split("\n")
        .filter((l) => !l.includes(mark))
        .join("\n");
      if (!r.err.includes(startLine)) {
        const why = `docker exec が、コンテナの中の命令を始める前に失敗した（docker の終了コード ${r.code}）: ${tail(err, 300)}`;
        if (n >= waits.length) throw new Unverified(`${why}\n${n + 1}回流して、1度も始まらなかった: ${what}`);
        note(`retry: ${why}\n    ${waits[n] / 1000}秒待って、やり直す（${n + 2}回目）: ${what}`);
        Bun.sleepSync(waits[n]);
        continue;
      }
      if (!done) throw new Unverified(`docker exec が、コンテナの中の命令の途中で切れた（docker の終了コード ${r.code}）: ${what}: ${tail(err, 300)}`);
      if (done[1] !== "0") throw new ScriptFailed(`コンテナの中の命令が、終了コード ${done[1]} で終わった: ${what}: ${tail(err, 600)}`);
      return r.out;
    }
  };

  /** 流れる標準エラーの頭から、始まりの目印を外す。started は、目印があったか */
  const splitStart = (stream: ReadableStream<Uint8Array>) => {
    const head = new TextEncoder().encode(`${startLine}\n`);
    let found!: (v: boolean) => void;
    const started = new Promise<boolean>((ok) => (found = ok));
    const rest = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        const reader = stream.getReader();
        let held: Uint8Array | null = new Uint8Array(0);
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!held) {
            ctrl.enqueue(value);
            continue;
          }
          const all: Uint8Array = new Uint8Array(held.length + value.length);
          all.set(held);
          all.set(value, held.length);
          const same = head.subarray(0, all.length).every((b, i) => b === all[i]);
          if (same && all.length < head.length) {
            held = all;
            continue;
          }
          found(same);
          const body = same ? all.subarray(head.length) : all;
          if (body.length) ctrl.enqueue(body);
          held = null;
        }
        if (held) {
          found(false);
          if (held.length) ctrl.enqueue(held);
        }
        ctrl.close();
      },
    });
    return { rest, started };
  };

  return { bin, startLine, raw, must, sh, splitStart };
}
