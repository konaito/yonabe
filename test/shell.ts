export function codeOutsideQuotes(src: string): string {
  let i = 0;
  const pending: { word: string; tabs: boolean }[] = [];
  const skipHeredocs = () => {
    for (const { word, tabs } of pending.splice(0)) {
      while (i < src.length) {
        const end = src.indexOf("\n", i);
        const line = src.slice(i, end < 0 ? src.length : end);
        i = end < 0 ? src.length : end + 1;
        if ((tabs ? line.replace(/^\t+/, "") : line) === word) break;
      }
    }
  };
  const code = (inSub: boolean): string => {
    let out = "";
    let depth = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") { out += "  "; i += 2; continue; }
      if (c === "'") { const j = src.indexOf("'", i + 1); i = j < 0 ? src.length : j + 1; out += "''"; continue; }
      if (c === '"') { i++; out += `"${quoted()}"`; continue; }
      if (c === "$" && src[i + 1] === "(") { i += 2; out += `$(${code(true)})`; continue; }
      if (c === "#" && (i === 0 || /[\s;&|(]/.test(src[i - 1]))) { while (i < src.length && src[i] !== "\n") i++; continue; }
      const here = /^<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(src.slice(i, i + 80));
      if (here && src[i - 1] !== "<") { pending.push({ word: here[3], tabs: here[1] === "-" }); out += here[0]; i += here[0].length; continue; }
      if (c === "\n" && pending.length) { out += c; i++; skipHeredocs(); continue; }
      if (inSub && c === "(") depth++;
      if (inSub && c === ")" && depth-- === 0) { i++; return out; }
      out += c;
      i++;
    }
    return out;
  };
  const quoted = (): string => {
    let out = "";
    while (i < src.length && src[i] !== '"') {
      if (src[i] === "\\") { i += 2; continue; }
      if (src[i] === "$" && src[i + 1] === "(") { i += 2; out += `$(${code(true)})`; continue; }
      i++;
    }
    i++;
    return out;
  };
  return code(false);
}

function closing(code: string, open: number, [l, r]: string): number {
  let depth = 0;
  for (let j = open; j < code.length; j++) {
    if (code[j] === l) depth++;
    if (code[j] === r && --depth === 0) return j;
  }
  return code.length;
}

const FUNCTION = /(?:^|[\s;&|{(])([A-Za-z_][\w-]*)\s*\(\)\s*\{/g;
const functions = (code: string) =>
  [...code.matchAll(FUNCTION)].map((m) => {
    const open = (m.index ?? 0) + m[0].length - 1;
    return { name: m[1], start: open, end: closing(code, open, "{}") };
  });
const calling = (names: Set<string>) => new RegExp(`(?<![\\w$.\\-/])(?:${[...names].map((n) => n.replace(/-/g, "\\-")).join("|")})(?![\\w\\-=.])`);

// bash の set -e は、$( ) の失敗で止まるのを、代入の右辺全体に置いたときだけにする。||、&&、if の下で呼ばれた関数の中では、代入の失敗でも止まらない（#69）
export function unsafeReads(src: string, roots = ["ab", "agent-browser"]): string[] {
  const code = codeOutsideQuotes(src);
  const readers = new Set(roots);
  for (let grew = true; grew; ) {
    grew = false;
    for (const f of functions(code)) {
      if (!readers.has(f.name) && calling(readers).test(code.slice(f.start, f.end))) {
        readers.add(f.name);
        grew = true;
      }
    }
  }
  const reads = calling(readers);
  const subs: { text: string; read: boolean }[] = [];
  let flat = "";
  for (let i = 0; i < code.length; i++) {
    if ("$<>".includes(code[i]) && code[i + 1] === "(") {
      const end = closing(code, i + 1, "()");
      const text = code.slice(i, end + 1);
      flat += `${code[i] === "$" ? "" : code[i]}@${subs.length}@`;
      subs.push({ text, read: reads.test(text.slice(2, -1)) });
      i = end;
      continue;
    }
    flat += code[i];
  }
  flat = flat.replace(/\bdie\s+"[^"]*"/g, 'die ""');
  const assigned = new Map<number, number>();
  for (const m of flat.matchAll(/(?:^|[;&|{(\n)]|\b(?:then|do|else))[ \t]*[A-Za-z_]\w*="?@(\d+)@"?(?=[ \t]*(?:$|[;&|)}\n]))/gm)) {
    assigned.set(Number(m[1]), (m.index ?? 0) + m[0].length);
  }
  const bodies = functions(flat);
  const found: string[] = [];
  for (const m of flat.matchAll(/@(\d+)@/g)) {
    const n = Number(m[1]);
    if (!subs[n].read) continue;
    const line = flat.slice(flat.lastIndexOf("\n", m.index) + 1, flat.indexOf("\n", m.index) < 0 ? flat.length : flat.indexOf("\n", m.index)).trim();
    const shown = line.replace(/@(\d+)@/g, (_, k) => subs[Number(k)].text);
    const end = assigned.get(n);
    if (end === undefined) {
      found.push(`代入の右辺の外で読んでいる: ${shown}`);
      continue;
    }
    const inFunction = bodies.some((b) => (m.index ?? 0) > b.start && (m.index ?? 0) < b.end);
    const handled = /^[ \t]*\|\|/.test(flat.slice(end)) || /\|\|\s*(?:true|:)\s*\)$/.test(subs[n].text);
    if (inFunction && !handled) found.push(`関数の中の読み込みを || で受けていない: ${shown}`);
  }
  return found;
}

export function functionSource(src: string, name: string): string {
  const start = new RegExp(`^${name}\\(\\) \\{`, "m").exec(src);
  if (!start) throw new Error(`関数が無い: ${name}`);
  const lines = src.slice(start.index).split("\n");
  for (let n = 1; n <= lines.length; n++) {
    const body = lines.slice(0, n).join("\n");
    const code = codeOutsideQuotes(body);
    if ((code.match(/\{/g) ?? []).length === (code.match(/\}/g) ?? []).length) return body;
  }
  throw new Error(`関数が閉じていない: ${name}`);
}
