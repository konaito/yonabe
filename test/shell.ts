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
const calling = (names: Set<string>) => new RegExp(`(?<![\\w$.\\-/])(?:${[...names].map((n) => n.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")).join("|")})(?![\\w\\-=.])`);

function readerNames(code: string, roots: string[]): Set<string> {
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
  return readers;
}

// bash の set -e は、$( ) の失敗で止まるのを、代入の右辺全体に置いたときだけにする。||、&&、if の下で呼ばれた関数の中では、代入の失敗でも止まらない（#69）
export function unsafeReads(src: string, roots = ["ab", "agent-browser"]): string[] {
  const code = codeOutsideQuotes(src);
  const reads = calling(readerNames(code, roots));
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

type Part = { kind: "lit" | "var" | "sub"; text: string };
type Word = { parts: Part[]; line: number };
type Token = { word: Word } | { op: string; line: number };

function closingParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") { i++; continue; }
    if (c === "'") { i = src.indexOf("'", i + 1); if (i < 0) return src.length; continue; }
    if (c === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === "\\") i++;
        else if (src[i] === "$" && src[i + 1] === "(") i = closingParen(src, i + 1);
      }
      continue;
    }
    if (c === "(") depth++;
    if (c === ")" && --depth === 0) return i;
  }
  return src.length;
}

function closingBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return i;
  }
  return src.length;
}

export function shellTokens(src: string): Token[] {
  const out: Token[] = [];
  const pending: { word: string; tabs: boolean }[] = [];
  let i = 0;
  let line = 1;
  let parts: Part[] | null = null;
  let wordLine = 1;
  const take = (to: number) => {
    const text = src.slice(i, Math.max(to, i + 1));
    line += text.split("\n").length - 1;
    i += text.length;
    return text;
  };
  const add = (kind: Part["kind"], text: string) => {
    if (!parts) { parts = []; wordLine = line; }
    const last = parts.at(-1);
    if (kind === "lit" && last?.kind === "lit") last.text += text;
    else parts.push({ kind, text });
  };
  const end = () => { if (parts) out.push({ word: { parts, line: wordLine } }); parts = null; };
  const dollar = (): boolean => {
    if (src[i + 1] === "(") { add("sub", take(closingParen(src, i + 1) + 1)); return true; }
    if (src[i + 1] === "{") { add("var", take(closingBrace(src, i + 1) + 1)); return true; }
    const name = /^\$(?:[A-Za-z_]\w*|[0-9?#@*$!-])/.exec(src.slice(i, i + 64));
    if (name) { add("var", take(i + name[0].length)); return true; }
    return false;
  };
  const skipHeredocs = () => {
    for (const { word, tabs } of pending.splice(0)) {
      while (i < src.length) {
        const eol = src.indexOf("\n", i);
        const text = take(eol < 0 ? src.length : eol + 1).replace(/\n$/, "");
        if ((tabs ? text.replace(/^\t+/, "") : text) === word) break;
      }
    }
  };
  while (i < src.length) {
    const c = src[i];
    const rest = src.slice(i, i + 80);
    if (rest.startsWith("\\\n")) { take(i + 2); continue; }
    if (c === "\\") { add("lit", src[i + 1] ?? ""); take(i + 2); continue; }
    if (c === " " || c === "\t") { end(); take(i + 1); continue; }
    if (c === "\n") { end(); out.push({ op: "\n", line }); take(i + 1); skipHeredocs(); continue; }
    if (c === "#" && !parts) { const eol = src.indexOf("\n", i); take(eol < 0 ? src.length : eol); continue; }
    if (c === "'") { const j = src.indexOf("'", i + 1); add("lit", take(j < 0 ? src.length : j + 1).slice(1, -1)); continue; }
    if (rest.startsWith("$'")) {
      let j = i + 2;
      while (j < src.length && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
      add("lit", take(j + 1).slice(2, -1));
      continue;
    }
    if (c === '"') {
      take(i + 1);
      if (!parts) { parts = []; wordLine = line; }
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && '$`"\\'.includes(src[i + 1])) { add("lit", src[i + 1]); take(i + 2); continue; }
        if (src[i] === "$" && dollar()) continue;
        add("lit", take(i + 1));
      }
      take(i + 1);
      continue;
    }
    if (c === "$" && dollar()) continue;
    if ((c === "<" || c === ">") && src[i + 1] === "(") { add("sub", take(closingParen(src, i + 1) + 1)); continue; }
    if (rest.startsWith("((") && !parts) { add("lit", take(closingParen(src, i) + 1)); end(); continue; }
    const here = /^<<(-?)[ \t]*(['"]?)([A-Za-z_]\w*)\2/.exec(rest);
    if (here) { end(); pending.push({ word: here[3], tabs: here[1] === "-" }); out.push({ op: "<<", line }); take(i + here[0].length); continue; }
    const op = /^(?:<<<|&&|\|\||;;|&>>?|>>|>&|<&|[;&|()<>])/.exec(rest);
    if (op) {
      const before = parts as Part[] | null;
      const fd = "<>".includes(op[0][0]) && before?.length === 1 && before[0].kind === "lit" && /^\d+$/.test(before[0].text) ? before[0].text : "";
      if (fd) parts = null;
      end();
      out.push({ op: fd + op[0], line });
      take(i + op[0].length);
      continue;
    }
    add("lit", take(i + 1));
  }
  end();
  return out;
}

type Command = { words: Word[]; line: number; merged: boolean };
const REDIRECT = /^\d*(?:<<<|<|>|>>|>&|<&)$|^&>>?$/;
const KEYWORD = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "fi", "done", "esac"]);
const literal = (w: Word | undefined) => (w && w.parts.every((p) => p.kind === "lit") ? w.parts.map((p) => p.text).join("") : null);

function commands(tokens: Token[]): { list: Command[]; bodies: Map<string, Command[]> } {
  const list: Command[] = [];
  const bodies = new Map<string, Command[]>();
  let words: Word[] = [];
  let redirect = "";
  let merged = false;
  const flush = () => { if (words.length) list.push({ words, line: words[0].line, merged }); words = []; merged = false; };
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const next = tokens[k + 1];
    if ("op" in t) {
      if (t.op === "(" && words.length === 1 && next && "op" in next && next.op === ")") {
        const name = literal(words[0]);
        words = [];
        const open = tokens.findIndex((u, j) => j > k + 1 && "word" in u);
        if (name && open > 0 && literal((tokens[open] as { word: Word }).word) === "{") {
          let depth = 0;
          let close = open;
          for (; close < tokens.length; close++) {
            const w = tokens[close];
            const text = "word" in w ? literal(w.word) : null;
            if (text === "{") depth++;
            if (text === "}" && --depth === 0) break;
          }
          bodies.set(name, commands(tokens.slice(open + 1, close)).list);
        }
        k++;
        continue;
      }
      if (REDIRECT.test(t.op)) { redirect = t.op; if (t.op.startsWith("&>")) merged = true; }
      else if (t.op !== "<<") flush();
      continue;
    }
    if (redirect) { if (redirect === "2>&" && literal(t.word) === "1") merged = true; redirect = ""; continue; }
    words.push(t.word);
  }
  flush();
  return { list, bodies };
}

const PARAM = /^\$(?:(\d)|\{(\d)(?:(:?)[-=]([^}]*))?\})$/;
function substitute(words: Word[], args: Word[]): Word[] {
  return words.map((w) => ({
    line: w.line,
    parts: w.parts.flatMap((p) => {
      const m = p.kind === "var" ? PARAM.exec(p.text) : null;
      if (!m) return [p];
      const arg = args[Number(m[1] ?? m[2]) - 1];
      const unset = arg === undefined || (m[3] === ":" && literal(arg) === "");
      if (!unset) return arg.parts;
      return m[4] === undefined ? [] : [{ kind: "lit" as const, text: m[4] }];
    }),
  }));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Readers = { reads: RegExp; roots: string[]; bodies: Map<string, Command[]> };

function loud(last: Command | undefined, r: Readers, depth = 0): boolean {
  const head = literal(last?.words[0]) ?? "";
  if (!last || depth > 4) return false;
  if (r.roots.includes(head)) return last.merged;
  return loud(r.bodies.get(head)?.at(-1), r, depth + 1);
}

// 読めなかった $( ) は空になる。grep -c と wc は、空を読んで 0 を出す。最後に読む命令が 2>&1 なら、失敗の文が出る
function failedRead(sub: Part, r: Readers): string[] {
  const inner = sub.text.slice(2, -1);
  const code = codeOutsideQuotes(inner);
  if (!r.reads.test(code) || loud(commands(shellTokens(inner)).list.at(-1), r)) return [];
  return /\bgrep\b[^|;&]*\s-[A-Za-z]*c|\bwc\s+-[lwc]|\|\|\s*echo\s+0\b/.test(code) ? ["", "0"] : [""];
}

function passesWhenUnread(actual: Word, expected: Word, op: string, r: Readers): boolean {
  const want = expected.parts.map((p) => (p.kind === "lit" ? p.text : "\u0001")).join("");
  return actual.parts.some((part, k) =>
    (part.kind === "sub" ? failedRead(part, r) : []).some((value) => {
      const got = actual.parts.map((p, j) => (j === k ? escape(value) : p.kind === "lit" ? escape(p.text) : "[\\s\\S]*")).join("");
      const same = new RegExp(`^${got}$`).test(want);
      return op === "!=" || op === "-ne" ? !(same && actual.parts.length === 1) : same;
    }),
  );
}

function comparison(words: Word[], r: Readers): boolean {
  const head = literal(words[0]);
  if (head !== "[" && head !== "[[" && head !== "test") return false;
  const args = words.slice(1);
  if (["]", "]]"].includes(literal(args.at(-1)) ?? "")) args.pop();
  if (args.length === 2 && literal(args[0]) === "-z") return passesWhenUnread(args[1], { parts: [], line: 0 }, "=", r);
  const op = literal(args[1]) ?? "";
  if (args.length !== 3 || !["=", "==", "!=", "-eq", "-ne"].includes(op)) return false;
  return passesWhenUnread(args[0], args[2], op, r) || passesWhenUnread(args[2], args[0], op, r);
}

// 空か 0 を期待する比較に、読み込みの $( ) をそのまま渡すと、読めなかった回も通る（#78）
// worker_exec は scripts/prod-shape.sh に、container-scan.sh は別の台本にあり、同じファイルの関数をたどっても見つからない
export function emptyReadPasses(src: string, roots = ["ab", "agent-browser", "curl", "docker", "worker_exec", "scripts/container-scan.sh"]): string[] {
  const { list, bodies } = commands(shellTokens(src));
  const r: Readers = { reads: calling(readerNames(codeOutsideQuotes(src), roots)), roots, bodies };
  const strip = (words: Word[]) => {
    let k = 0;
    while (k < words.length && (KEYWORD.has(literal(words[k]) ?? "") || (words[k].parts[0]?.kind === "lit" && /^[A-Za-z_]\w*\+?=/.test(words[k].parts[0].text)))) k++;
    return words.slice(k);
  };
  const flagged = (words: Word[], depth: number, inline: boolean): boolean => {
    const ws = strip(words);
    if (comparison(ws, r)) return true;
    const body = inline && depth < 4 ? bodies.get(literal(ws[0]) ?? "") : undefined;
    return !!body?.some((c) => !own.has(c.line) && flagged(substitute(c.words, ws.slice(1)), depth + 1, true));
  };
  const own = new Set(list.filter((c) => flagged(c.words, 0, false)).map((c) => c.line));
  const lines = src.split("\n");
  const found = new Set(list.filter((c) => own.has(c.line) || flagged(c.words, 0, true)).map((c) => c.line));
  return [...found].sort((a, b) => a - b).map((n) => `${n}: ${lines[n - 1].trim()}`);
}

