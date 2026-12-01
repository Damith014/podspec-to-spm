// Small lexer for the subset of Ruby used in .podspec files.
// Handles strings (with #{} interpolation), heredocs, %w/%i/%q literals,
// symbols, labels (key:), comments and =begin/=end blocks.

export type TokType =
  | 'ident' | 'const' | 'label' | 'str' | 'sym' | 'num' | 'words' | 'punct' | 'nl' | 'eof';

export interface StrPart { lit?: string; expr?: string }

export interface Tok {
  t: TokType;
  v: string;
  line: number;
  /** for str: literal/interpolated parts */
  parts?: StrPart[];
  /** for words (%w/%i): the items */
  items?: string[];
  /** true when whitespace preceded the token */
  spaced?: boolean;
}

const PUNCTS = ['...', '**=', '||=', '&&=', '<=>', '===', '=>', '==', '!=', '=~', '!~', '::', '..', '&&', '||', '<<', '>>', '<=', '>=', '+=', '-=', '*=', '/=', '->',
  '=', ',', '.', '(', ')', '[', ']', '{', '}', '|', '+', '-', '*', '/', '<', '>', '!', '?', ':', '&', '%', '^', '~', ';'];

const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };

export function lex(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  let line = 1;
  let spaced = false;
  const pendingHeredocs: { id: string; squiggly: boolean; dash: boolean; tok: Tok }[] = [];
  const n = src.length;

  const push = (t: TokType, v: string, extra: Partial<Tok> = {}) => {
    toks.push({ t, v, line, spaced, ...extra });
    spaced = false;
  };

  const atLineStart = (pos: number) => pos === 0 || src[pos - 1] === '\n';

  const readHeredocBodies = () => {
    for (const h of pendingHeredocs) {
      const bodyLines: string[] = [];
      while (i < n) {
        let end = src.indexOf('\n', i);
        if (end === -1) end = n;
        const raw = src.slice(i, end);
        i = end + 1;
        line++;
        const check = h.dash || h.squiggly ? raw.trim() : raw;
        if (check === h.id) break;
        bodyLines.push(raw);
      }
      let body = bodyLines;
      if (h.squiggly) {
        const ind = Math.min(...body.filter(l => l.trim()).map(l => l.match(/^[ \t]*/)![0].length), Infinity);
        if (isFinite(ind)) body = body.map(l => l.slice(ind));
      }
      const text = body.join('\n') + (body.length ? '\n' : '');
      h.tok.v = text;
      h.tok.parts = [{ lit: text }];
    }
    pendingHeredocs.length = 0;
  };

  while (i < n) {
    const c = src[i];

    // =begin ... =end block comments
    if (c === '=' && atLineStart(i) && src.startsWith('=begin', i)) {
      const endIdx = src.indexOf('\n=end', i);
      const stop = endIdx === -1 ? n : src.indexOf('\n', endIdx + 1);
      const chunk = src.slice(i, stop === -1 ? n : stop);
      line += (chunk.match(/\n/g) || []).length;
      i = stop === -1 ? n : stop;
      continue;
    }
    if (src.startsWith('__END__', i) && atLineStart(i)) break;

    if (c === ' ' || c === '\t' || c === '\r') { i++; spaced = true; continue; }
    if (c === '\\' && src[i + 1] === '\n') { i += 2; line++; spaced = true; continue; }
    if (c === '\\' && src[i + 1] === '\r' && src[i + 2] === '\n') { i += 3; line++; spaced = true; continue; }
    if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '\n') {
      push('nl', '\n');
      i++;
      line++;
      if (pendingHeredocs.length) readHeredocBodies();
      continue;
    }

    // heredoc start: <<-ID, <<~ID, <<ID, with optional quotes
    if (c === '<' && src[i + 1] === '<') {
      const m = /^<<([-~]?)(['"`]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(src.slice(i, i + 80));
      // `x << y` (shift) has a space after <<, a heredoc does not
      if (m) {
        const tok: Tok = { t: 'str', v: '', line, spaced, parts: [] };
        toks.push(tok);
        spaced = false;
        pendingHeredocs.push({ id: m[3], squiggly: m[1] === '~', dash: m[1] === '-', tok });
        i += m[0].length;
        continue;
      }
    }

    // strings
    if (c === '"' || c === '`') { i = readDq(i + 1, c); continue; }
    if (c === "'") { i = readSq(i + 1, "'"); continue; }

    // percent literals
    if (c === '%' && /[wWiIqQ([{<]/.test(src[i + 1] || '')) {
      let kind = src[i + 1];
      let j = i + 2;
      if (/[([{<|!\/]/.test(kind)) { j = i + 1; kind = 'Q'; }
      const open = src[j];
      if (open && /[([{<|!\/^]/.test(open)) {
        const close = CLOSERS[open] || open;
        let depth = 1;
        let k = j + 1;
        let body = '';
        while (k < n) {
          const ch = src[k];
          if (ch === '\\') { body += src[k + 1]; k += 2; continue; }
          if (ch === open && close !== open) depth++;
          else if (ch === close) { depth--; if (depth === 0) break; }
          if (ch === '\n') line++;
          body += ch;
          k++;
        }
        i = k + 1;
        if (kind === 'w' || kind === 'W' || kind === 'i' || kind === 'I') {
          push('words', body, { items: body.split(/\s+/).filter(Boolean) });
        } else {
          push('str', body, { parts: kind === 'Q' ? splitInterp(body) : [{ lit: body }] });
        }
        continue;
      }
    }

    // symbols  :foo  :"foo"   (but not ::)
    if (c === ':' && src[i + 1] !== ':') {
      const prev = toks[toks.length - 1];
      const m = /^:([A-Za-z_][A-Za-z0-9_]*[?!=]?)/.exec(src.slice(i, i + 100));
      if (m && !(prev && !spaced && (prev.t === 'ident' || prev.t === 'const'))) {
        push('sym', m[1]);
        i += m[0].length;
        continue;
      }
      if (src[i + 1] === '"' || src[i + 1] === "'") {
        const q = src[i + 1];
        const start = toks.length;
        i = q === '"' ? readDq(i + 2, '"') : readSq(i + 2, "'");
        const t = toks[start];
        if (t) { t.t = 'sym'; }
        continue;
      }
    }

    // numbers
    if (/[0-9]/.test(c)) {
      const m = /^[0-9][0-9_]*(\.[0-9][0-9_]*)*/.exec(src.slice(i, i + 50))!;
      push('num', m[0].replace(/_/g, ''));
      i += m[0].length;
      continue;
    }

    // identifiers / constants / labels
    if (/[A-Za-z_@$]/.test(c)) {
      const m = /^[@$]{0,2}[A-Za-z_][A-Za-z0-9_]*[?!]?/.exec(src.slice(i, i + 200))!;
      let word = m[0];
      let j = i + word.length;
      // label  key:  (not key::)
      if (src[j] === ':' && src[j + 1] !== ':') {
        const after = src[j + 1];
        if (after === undefined || /[\s"'\[{(0-9A-Za-z:%-]/.test(after)) {
          // avoid ternary `a ? b : c` – lexer can't know; ternaries are rare in podspecs
          push('label', word);
          i = j + 1;
          continue;
        }
      }
      if (word.endsWith('?') || word.endsWith('!')) {
        // `foo!=` would be wrong; keep simple
        if (src[j] === '=' && src[j + 1] !== '=' && src[j + 1] !== '~') { word = word.slice(0, -1); j--; }
      }
      push(/^[A-Z]/.test(word) ? 'const' : 'ident', word);
      i = j;
      continue;
    }

    const p = PUNCTS.find(p => src.startsWith(p, i));
    if (p) {
      push(p === ';' ? 'nl' : 'punct', p === ';' ? '\n' : p);
      i += p.length;
      continue;
    }
    // unknown char: skip
    i++;
  }
  push('nl', '\n');
  push('eof', '');
  return toks;

  function readSq(j: number, q: string): number {
    let s = '';
    while (j < n && src[j] !== q) {
      if (src[j] === '\\' && (src[j + 1] === q || src[j + 1] === '\\')) { s += src[j + 1]; j += 2; continue; }
      if (src[j] === '\n') line++;
      s += src[j];
      j++;
    }
    push('str', s, { parts: [{ lit: s }] });
    return j + 1;
  }

  function readDq(j: number, q: string): number {
    const parts: StrPart[] = [];
    let s = '';
    const startLine = line;
    while (j < n && src[j] !== q) {
      const ch = src[j];
      if (ch === '\\') {
        const e = src[j + 1];
        const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', s: ' ', e: '\x1b' };
        s += map[e] ?? e;
        j += 2;
        continue;
      }
      if (ch === '#' && src[j + 1] === '{') {
        if (s) { parts.push({ lit: s }); s = ''; }
        let depth = 1;
        let k = j + 2;
        let expr = '';
        while (k < n) {
          if (src[k] === '{') depth++;
          if (src[k] === '}') { depth--; if (depth === 0) break; }
          expr += src[k];
          k++;
        }
        parts.push({ expr });
        j = k + 1;
        continue;
      }
      if (ch === '\n') line++;
      s += ch;
      j++;
    }
    if (s || !parts.length) parts.push({ lit: s });
    toks.push({ t: 'str', v: parts.map(p => p.lit ?? '').join(''), line: startLine, spaced, parts });
    spaced = false;
    return j + 1;
  }
}

function splitInterp(body: string): StrPart[] {
  const parts: StrPart[] = [];
  let s = '';
  for (let j = 0; j < body.length; j++) {
    if (body[j] === '#' && body[j + 1] === '{') {
      if (s) { parts.push({ lit: s }); s = ''; }
      let depth = 1;
      let k = j + 2;
      let expr = '';
      while (k < body.length) {
        if (body[k] === '{') depth++;
        if (body[k] === '}') { depth--; if (depth === 0) break; }
        expr += body[k];
        k++;
      }
      parts.push({ expr });
      j = k;
      continue;
    }
    s += body[j];
  }
  if (s || !parts.length) parts.push({ lit: s });
  return parts;
}
