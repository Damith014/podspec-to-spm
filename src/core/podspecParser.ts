// Evaluates the static parts of a Ruby .podspec without Ruby or CocoaPods.
// Anything dynamic (Dir.glob, File.read, if/else, loops) is skipped and
// reported, so the user knows exactly what to check by hand.

import { lex, Tok } from './rubyLexer';
import { Diagnostic, PLATFORMS, PlatformName, PodSpec, SpecAttrs } from './model';

class Sym { constructor(public name: string) {} }
class Unknown { constructor(public why: string) {} }
type Val = string | boolean | null | Sym | Unknown | Val[] | Map<string, Val>;

const SKIP_BLOCK_KW = new Set(['if', 'unless', 'while', 'until', 'case', 'begin', 'def', 'class', 'module', 'for']);

const ALIASES: Record<string, string> = {
  framework: 'frameworks',
  weak_framework: 'weak_frameworks',
  library: 'libraries',
  resource: 'resources',
  vendored_framework: 'vendored_frameworks',
  vendored_library: 'vendored_libraries',
  swift_version: 'swift_versions',
  default_subspec: 'default_subspecs',
  compiler_flag: 'compiler_flags',
  script_phase: 'script_phases',
  user_target_xcconfig: 'user_target_xcconfig',
  xcconfig: 'xcconfig',
  preserve_path: 'preserve_paths',
};

const LIST_ATTRS = new Set(['source_files', 'exclude_files', 'public_header_files', 'private_header_files', 'resources',
  'frameworks', 'weak_frameworks', 'libraries', 'vendored_frameworks', 'vendored_libraries', 'compiler_flags',
  'preserve_paths', 'swift_versions', 'default_subspecs', 'project_header_files']);
const HASH_ATTRS = new Set(['resource_bundles', 'pod_target_xcconfig', 'user_target_xcconfig', 'xcconfig']);
const STRING_ATTRS = new Set(['name', 'version', 'module_name', 'header_dir', 'prepare_command', 'header_mappings_dir']);
const NESTED_SPEC_METHODS = new Set(['subspec', 'test_spec', 'app_spec']);

export interface ParseResult { spec?: PodSpec; diagnostics: Diagnostic[] }

export function parsePodspecRuby(src: string, file?: string): ParseResult {
  const p = new Parser(lex(src), file);
  try {
    p.program();
  } catch (e) {
    p.diag('error', `Podspec parser stopped: ${(e as Error).message}`, p.cur().line);
  }
  if (!p.root) p.diag('error', 'No `Pod::Spec.new do |s| ... end` block found.', 1);
  return { spec: p.root, diagnostics: p.diags };
}

class Parser {
  pos = 0;
  root?: PodSpec;
  diags: Diagnostic[] = [];
  vars = new Map<string, Val>();
  specVars = new Map<string, PodSpec>();

  constructor(private toks: Tok[], private file?: string) {}

  cur(): Tok { return this.toks[this.pos]; }
  peek(k = 1): Tok { return this.toks[Math.min(this.pos + k, this.toks.length - 1)]; }
  next(): Tok { return this.toks[this.pos++]; }
  is(v: string, t: Tok = this.cur()) { return t.t === 'punct' && t.v === v; }
  isKw(v: string, t: Tok = this.cur()) { return t.t === 'ident' && t.v === v; }
  skipNl() { while (this.cur().t === 'nl') this.pos++; }
  expect(v: string) {
    if (!this.is(v)) throw new Error(`expected '${v}' at line ${this.cur().line}, got '${this.cur().v}'`);
    this.pos++;
  }
  diag(severity: Diagnostic['severity'], message: string, line?: number) {
    this.diags.push({ severity, message, line, file: this.file });
  }

  program() {
    for (;;) {
      this.skipNl();
      if (this.cur().t === 'eof') return;
      this.safeStatement(true);
    }
  }

  /** one bad line must not lose the whole podspec: report it and move on */
  safeStatement(topLevel: boolean) {
    const start = this.pos;
    const line = this.cur().line;
    try {
      this.statement(topLevel);
      if (this.pos === start) this.pos++; // stray `end` / `}`: never loop on it
    } catch (e) {
      if ((e as Error).message.startsWith('unexpected end of file')) throw e;
      this.pos = start;
      const mentions = this.skipStatement(false);
      if (this.pos === start) this.pos++;
      this.diag('warning', `Line ${line}: couldn't read this Ruby (${(e as Error).message})${mentions ? '. Check this spec setting by hand.' : '; skipped.'}`, line);
    }
  }

  /** parse statements until matching `end` (or `}` for brace blocks) */
  body(close: 'end' | '}') {
    for (;;) {
      this.skipNl();
      const t = this.cur();
      if (t.t === 'eof') throw new Error('unexpected end of file inside block');
      if (close === 'end' && this.isKw('end')) { this.pos++; return; }
      if (close === '}' && this.is('}')) { this.pos++; return; }
      this.safeStatement(false);
    }
  }

  statement(topLevel: boolean) {
    const t = this.cur();
    const startLine = t.line;

    // Pod::Spec.new do |s|  /  Pod::Specification.new
    if (t.t === 'const' && t.v === 'Pod' && this.is('::', this.peek()) && this.peek(2).t === 'const' && /^Spec(ification)?$/.test(this.peek(2).v) && this.is('.', this.peek(3)) && this.peek(4).v === 'new') {
      this.pos += 5;
      if (this.is('(')) this.skipBalanced();
      const spec: PodSpec = { name: '', lines: {} };
      if (!this.root) this.root = spec;
      this.block(spec);
      return;
    }

    if (t.t === 'ident' && (t.v === 'require' || t.v === 'require_relative' || t.v === 'load')) {
      this.skipStatement(false);
      return;
    }

    if (t.t === 'ident' && SKIP_BLOCK_KW.has(t.v)) {
      const mentions = this.skipStatement(true);
      if (mentions) this.diag('warning', `Line ${startLine}: \`${t.v}\` logic was skipped. Check these spec settings by hand.`, startLine);
      return;
    }

    // spec attribute:  s.attr = ..., s.ios.attr = ..., s.dependency 'X', s.subspec 'Y' do |ss|
    if (t.t === 'ident' && this.specVars.has(t.v) && this.is('.', this.peek()) && this.peek(2).t === 'ident') {
      const spec = this.specVars.get(t.v)!;
      this.pos += 2;
      let attr = this.next().v;
      let platform: PlatformName | undefined;
      if ((PLATFORMS as string[]).includes(attr) && this.is('.') && this.peek().t === 'ident') {
        platform = attr as PlatformName;
        this.pos++;
        attr = this.next().v;
      }
      if (attr === 'osx' || attr === 'macos') attr = 'osx';
      let args: Val[] = [];
      let assigned = false;
      let append = false;
      if (this.is('=') || this.is('+=')) {
        append = this.next().v === '+=';
        this.skipNl();
        args = this.argList();
        assigned = true;
      } else if (this.is('(') && !this.cur().spaced) {
        this.pos++;
        args = this.argList(')');
        this.expect(')');
      } else if (this.startsArg()) {
        args = this.argList();
      }
      if (NESTED_SPEC_METHODS.has(attr) && (this.isKw('do') || this.is('{'))) {
        const name = args.length ? asStr(args[0]) : attr === 'test_spec' ? 'Tests' : attr === 'app_spec' ? 'App' : undefined;
        if (name === undefined) {
          this.diag('warning', `Line ${startLine}: ${attr} name could not be read; skipped.`, startLine);
          this.skipBlock();
          return;
        }
        const child: PodSpec = { name, lines: { name: startLine } };
        if (attr === 'subspec') (spec.subspecs ??= []).push(child);
        else if (attr === 'test_spec') (spec.testspecs ??= []).push(child);
        else (spec.appspecs ??= []).push(child);
        this.block(child);
        return;
      }
      this.modifierTail(startLine);
      if (this.cur().t !== 'nl' && this.cur().t !== 'eof' && !this.closesBlock(this.cur())) {
        const important = (ALIASES[attr] ?? attr) in IMPORTANT;
        this.skipStatement(false);
        if (important) {
          this.diag('warning', `Line ${startLine}: \`${attr}\` could not be fully read; it was skipped. Set it by hand.`, startLine);
          return;
        }
      }
      if (append && LIST_ATTRS.has(ALIASES[attr] ?? attr)) {
        const key = ALIASES[attr] ?? attr;
        const cur = (platform ? spec.platformAttrs?.[platform] : spec) as Record<string, unknown> | undefined;
        args = [...((cur?.[key] as string[] | undefined) ?? []), ...args];
      }
      this.apply(spec, platform, attr, args, assigned, startLine);
      return;
    }

    if (this.eachLoop()) return;

    // local variable assignment: version = '1.0'
    if (t.t === 'ident' && this.is('=', this.peek())) {
      this.pos += 2;
      const vals = this.argList();
      this.vars.set(t.v, vals.length === 1 ? vals[0] : vals);
      this.modifierTail(startLine);
      return;
    }

    const mentions = this.skipStatement(false);
    if (mentions) this.diag('warning', `Line ${startLine}: Ruby code here couldn't be read statically (loops, Dir.glob, File.read…). Check it by hand.`, startLine);
    void topLevel;
  }

  /** `%w[A B].each do |n| ... end`, also over arrays, hashes and known variables */
  eachLoop(): boolean {
    const t = this.cur();
    const start = this.pos;
    if (!(t.t === 'words' || this.is('[') || this.is('{') || (t.t === 'ident' && this.vars.has(t.v)))) return false;
    let list: Val;
    try { list = this.primary(); } catch { this.pos = start; return false; }
    if (!this.is('.') || this.peek().v !== 'each' || !(this.isKw('do', this.peek(2)) || this.is('{', this.peek(2))) ||
      !(Array.isArray(list) || list instanceof Map) || (Array.isArray(list) && list.some(x => x instanceof Unknown))) { this.pos = start; return false; }
    this.pos += 2;
    const close = this.next().v === 'do' ? 'end' : '}';
    const names: string[] = [];
    if (this.is('|')) {
      this.pos++;
      while (!this.is('|') && this.cur().t !== 'eof') { const n = this.next(); if (n.t === 'ident') names.push(n.v); }
      this.pos++;
    }
    const items: Val[][] = list instanceof Map ? [...list].map(([k, v]) => [k, v]) : list.map(v => (names.length > 1 && Array.isArray(v) ? v : [v]));
    const bodyPos = this.pos;
    const saved = names.map(n => this.vars.get(n));
    // no items: run the body once for its extent only, against throw-away specs
    if (!items.length) { let depth = 1; this.pos = bodyPos; while (depth && this.cur().t !== 'eof') { const x = this.next(); if (close === 'end' ? x.t === 'ident' && x.v === 'do' : this.is('{', x)) depth++; else if (close === 'end' ? x.t === 'ident' && x.v === 'end' : this.is('}', x)) depth--; } return true; }
    for (const it of items) {
      this.pos = bodyPos;
      names.forEach((n, i) => this.vars.set(n, it[i] ?? null));
      this.body(close);
    }
    names.forEach((n, i) => { const v = saved[i]; if (v === undefined) this.vars.delete(n); else this.vars.set(n, v); });
    return true;
  }

  /** `do |x| ... end` or `{ |x| ... }` bound to spec */
  block(spec: PodSpec) {
    this.skipNl();
    let close: 'end' | '}';
    if (this.isKw('do')) { this.pos++; close = 'end'; }
    else if (this.is('{')) { this.pos++; close = '}'; }
    else throw new Error(`expected block at line ${this.cur().line}`);
    let varName = '';
    if (this.is('|')) {
      this.pos++;
      varName = this.next().v;
      while (!this.is('|') && this.cur().t !== 'eof') this.pos++;
      this.pos++;
    }
    const prev = this.specVars.get(varName);
    if (varName) this.specVars.set(varName, spec);
    this.body(close);
    if (varName) { if (prev) this.specVars.set(varName, prev); else this.specVars.delete(varName); }
  }

  skipBlock() {
    if (this.isKw('do')) { this.pos++; this.skipUntilEnd(); }
    else if (this.is('{')) this.skipBalanced();
  }

  skipUntilEnd() {
    let depth = 1;
    let lineStart = false;
    while (this.cur().t !== 'eof') {
      const t = this.next();
      if (t.t === 'nl') { lineStart = true; continue; }
      if (t.t === 'ident') {
        if (t.v === 'do' || (lineStart && SKIP_BLOCK_KW.has(t.v))) depth++;
        else if (t.v === 'end') { depth--; if (depth === 0) return; }
      }
      lineStart = false;
    }
  }

  skipBalanced() {
    const open = this.next().v;
    const close = open === '(' ? ')' : open === '[' ? ']' : '}';
    let depth = 1;
    while (this.cur().t !== 'eof') {
      const t = this.next();
      if (t.t === 'punct' && t.v === open) depth++;
      else if (t.t === 'punct' && t.v === close) { depth--; if (depth === 0) return; }
    }
  }

  /** Skip a statement; returns true if it touched a spec variable. */
  skipStatement(isBlockKw: boolean): boolean {
    let mentions = false;
    let depth = isBlockKw ? 1 : 0;
    let paren = 0;
    if (isBlockKw) this.pos++;
    let lineStart = false;
    while (this.cur().t !== 'eof') {
      const t = this.cur();
      if (t.t === 'nl') {
        if (depth === 0 && paren <= 0) { this.pos++; return mentions; }
        lineStart = true;
        this.pos++;
        continue;
      }
      // the enclosing block closes on this line: `do |x| x.a = 1 end` / `{ |x| x.a = 1 }`
      if (!isBlockKw && depth === 0 && paren === 0 && this.closesBlock(t)) return mentions;
      if (t.t === 'ident' && this.specVars.has(t.v)) mentions = true;
      if (t.t === 'punct' && '([{'.includes(t.v)) paren++;
      if (t.t === 'punct' && ')]}'.includes(t.v)) paren--;
      if (t.t === 'ident') {
        if (t.v === 'do' || (lineStart && SKIP_BLOCK_KW.has(t.v))) depth++;
        else if (t.v === 'end') {
          depth--;
          if (depth <= 0 && isBlockKw) { this.pos++; return mentions; }
        }
      }
      lineStart = false;
      this.pos++;
    }
    return mentions;
  }

  /** `... if cond` / `... unless cond` at the end of a statement */
  modifierTail(line: number) {
    if (this.isKw('if') || this.isKw('unless')) {
      this.diag('warning', `Line ${line}: a setting has an \`if/unless\` condition. It was applied as if the condition is true.`, line);
      while (this.cur().t !== 'nl' && this.cur().t !== 'eof' && !this.closesBlock(this.cur())) this.pos++;
    }
  }

  closesBlock(t: Tok) { return (t.t === 'ident' && t.v === 'end') || this.is('}', t); }


  startsArg(): boolean {
    const t = this.cur();
    if (!t.spaced) return false;
    return t.t === 'str' || t.t === 'sym' || t.t === 'num' || t.t === 'words' || t.t === 'label' || t.t === 'const' ||
      (t.t === 'ident' && !['do', 'if', 'unless', 'end', 'then', 'and', 'or'].includes(t.v)) || this.is('[') || this.is(':');
  }

  /** comma-separated expressions; newline ends the list unless after a comma */
  argList(close?: string): Val[] {
    const out: Val[] = [];
    const labels = new Map<string, Val>();
    for (;;) {
      if (close) this.skipNl();
      if (close && this.is(close)) break;
      if (this.cur().t === 'nl' || this.cur().t === 'eof') break;
      if (this.cur().t === 'label') {
        const k = this.next().v;
        this.skipNl();
        labels.set(k, this.expr());
      } else {
        const v = this.expr();
        if (this.is('=>')) {
          this.pos++;
          this.skipNl();
          labels.set(keyOf(v), this.expr());
        } else out.push(v);
      }
      if (this.is(',')) { this.pos++; this.skipNl(); continue; }
      break;
    }
    if (labels.size) out.push(labels);
    return out;
  }

  expr(): Val {
    let v = this.postfix(this.primary());
    while (this.is('+') || this.is('-')) {
      const op = this.next().v;
      this.skipNl();
      const r = this.postfix(this.primary());
      if (op === '+' && typeof v === 'string' && typeof r === 'string') v = v + r;
      else if (op === '+' && Array.isArray(v) && Array.isArray(r)) v = [...v, ...r];
      else v = new Unknown('arithmetic');
    }
    // ternary / boolean ops → unknown
    if (this.is('?') || this.is('&&') || this.is('||') || this.isKw('and') || this.isKw('or')) {
      while (!this.is(',') && !this.is(')') && !this.is(']') && !this.is('}') && this.cur().t !== 'nl' && this.cur().t !== 'eof') {
        if (this.is('(') || this.is('[') || this.is('{')) this.skipBalanced(); else this.pos++;
      }
      return new Unknown('conditional expression');
    }
    return v;
  }

  primary(): Val {
    const t = this.cur();
    switch (t.t) {
      case 'str': {
        this.pos++;
        let v = this.interp(t);
        // Ruby joins adjacent string literals: 'a' 'b'
        while (this.cur().t === 'str') {
          const r = this.interp(this.next());
          v = typeof v === 'string' && typeof r === 'string' ? v + r : new Unknown('string');
        }
        return v;
      }
      case 'sym': this.pos++; return new Sym(t.v);
      case 'num': this.pos++; return t.v;
      case 'words': this.pos++; return t.items!.slice();
      case 'label': {
        // bare hash without braces as a single value
        const m = new Map<string, Val>();
        while (this.cur().t === 'label') {
          const k = this.next().v;
          m.set(k, this.expr());
          if (this.is(',') && this.peek().t === 'label') { this.pos++; continue; }
          break;
        }
        return m;
      }
      case 'ident': {
        this.pos++;
        if (t.v === 'true') return true;
        if (t.v === 'false') return false;
        if (t.v === 'nil') return null;
        if (this.vars.has(t.v)) return this.vars.get(t.v)!;
        if (this.specVars.has(t.v)) return new SpecRef(this.specVars.get(t.v)!) as unknown as Val;
        if (this.is('(') && !this.cur().spaced) { this.skipBalanced(); }
        return new Unknown(`unknown name '${t.v}'`);
      }
      case 'const': {
        this.pos++;
        let name = t.v;
        while (this.is('::') && this.peek().t === 'const') { this.pos++; name += '::' + this.next().v; }
        if (this.is('[')) { this.skipBalanced(); return new Unknown(`${name}[...]`); }
        return new Unknown(`constant ${name}`);
      }
      case 'punct':
        if (t.v === '[') {
          this.pos++;
          const items = this.argList(']');
          this.expect(']');
          return items;
        }
        if (t.v === '{') {
          this.pos++;
          const m = new Map<string, Val>();
          for (;;) {
            this.skipNl();
            if (this.is('}')) break;
            let k: string;
            if (this.cur().t === 'label') k = this.next().v;
            else {
              k = keyOf(this.expr());
              this.skipNl();
              this.expect('=>');
            }
            this.skipNl();
            m.set(k, this.expr());
            this.skipNl();
            if (this.is(',')) { this.pos++; continue; }
            this.skipNl();
            if (this.is('}')) break;
            throw new Error(`unexpected '${this.cur().v}' in hash at line ${this.cur().line}`);
          }
          this.expect('}');
          return m;
        }
        if (t.v === '(') {
          this.pos++;
          this.skipNl();
          const v = this.expr();
          this.skipNl();
          this.expect(')');
          return v;
        }
        if (t.v === '-' && this.peek().t === 'num') { this.pos++; return '-' + this.next().v; }
        if (t.v === '!') { this.pos++; this.primary(); return new Unknown('negation'); }
        if (t.v === '->') { this.pos++; this.skipBlock(); return new Unknown('lambda'); }
        break;
    }
    throw new Error(`unexpected '${t.v || t.t}' at line ${t.line}`);
  }

  postfix(v: Val): Val {
    for (;;) {
      if ((this.is('.') || this.is('&.')) && (this.peek().t === 'ident' || this.peek().t === 'const')) {
        this.pos++;
        const m = this.next().v;
        let hadArgs = false;
        if (this.is('(') && !this.cur().spaced) { this.skipBalanced(); hadArgs = true; }
        if (this.isKw('do') || (this.is('{') && !this.cur().spaced)) { this.skipBlock(); v = new Unknown(`.${m} block`); continue; }
        if (v instanceof SpecRef) { v = v.read(m); continue; }
        if (['to_s', 'strip', 'freeze', 'strip_heredoc', 'squish', 'chomp', 'dup', 'to_str', 'lstrip', 'rstrip'].includes(m) && !hadArgs) {
          if (typeof v === 'string' && m !== 'to_s' && m !== 'freeze' && m !== 'dup' && m !== 'to_str') {
            v = m === 'strip_heredoc' ? dedent(v) : m === 'squish' ? v.trim().replace(/\s+/g, ' ') : m === 'chomp' ? v.replace(/\n$/, '') : m === 'lstrip' ? v.trimStart() : m === 'rstrip' ? v.trimEnd() : v.trim();
          } else if (v instanceof Sym && m === 'to_s') v = v.name;
          continue;
        }
        if (m === 'to_sym' && typeof v === 'string') { v = new Sym(v); continue; }
        v = new Unknown(`.${m}`);
        continue;
      }
      if (this.is('[') && !this.cur().spaced) { this.skipBalanced(); v = new Unknown('index'); continue; }
      return v;
    }
  }

  interp(t: Tok): Val {
    if (!t.parts || t.parts.every(p => p.lit !== undefined)) return t.v;
    let out = '';
    for (const p of t.parts) {
      if (p.lit !== undefined) { out += p.lit; continue; }
      const sub = new Parser(lex(p.expr!), this.file);
      sub.vars = this.vars;
      sub.specVars = this.specVars;
      try {
        const v = sub.postfix(sub.primary());
        const s = asStr(v instanceof SpecRef ? new Unknown('spec') : v);
        if (s === undefined) return new Unknown(`interpolation #{${p.expr}}`);
        out += s;
      } catch {
        return new Unknown(`interpolation #{${p.expr}}`);
      }
    }
    return out;
  }

  apply(spec: PodSpec, platform: PlatformName | undefined, rawAttr: string, args: Val[], assigned: boolean, line: number) {
    const attr = ALIASES[rawAttr] ?? rawAttr;
    spec.lines![attr] ??= line;
    const unknown = args.find(a => a instanceof Unknown || (Array.isArray(a) && a.some(x => x instanceof Unknown))) as Unknown | undefined;
    const important = attr in IMPORTANT;
    if (unknown && important) {
      this.diag('warning', `Line ${line}: \`${rawAttr}\` uses dynamic Ruby (${unwrapUnknown(unknown)}); it was not converted. Set it by hand.`, line);
      return;
    }
    void assigned;

    if (attr === 'platform') {
      const p = args[0] instanceof Sym ? normPlatform((args[0] as Sym).name) : undefined;
      if (p) (spec.platforms ??= {})[p] = asStr(args[1]) ?? null;
      return;
    }
    if (attr === 'platforms') {
      const m = args[0];
      if (m instanceof Map) for (const [k, v] of m) { const p = normPlatform(k); if (p) (spec.platforms ??= {})[p] = asStr(v) ?? null; }
      return;
    }
    if (attr === 'deployment_target') {
      const v = asStr(args[0]);
      if (platform) (spec.platforms ??= {})[platform] = v ?? null;
      else if (spec.platforms) for (const k of Object.keys(spec.platforms) as PlatformName[]) spec.platforms[k] = v ?? null;
      return;
    }
    if (attr === 'dependency') {
      const name = asStr(args[0]);
      if (!name) return;
      const reqs = args.slice(1).flatMap(flatStrings).filter(s => !s.startsWith(':'));
      const target: SpecAttrs = platform ? ((spec.platformAttrs ??= {})[platform] ??= {}) : spec;
      (target.dependencies ??= {})[name] = reqs;
      return;
    }
    if (attr === 'source') {
      const m = args[0];
      if (m instanceof Map) { const g = asStr(m.get('git')); if (g) spec.source_git = g; const t = asStr(m.get('tag')); if (t) spec.source_tag = t; }
      return;
    }
    if (attr === 'static_framework') { spec.static_framework = args[0] === true; return; }
    if (attr === 'requires_arc') {
      const v = args[0];
      spec.requires_arc = typeof v === 'boolean' ? v : flatStrings(args);
      return;
    }
    if (attr === 'module_map') { spec.module_map = typeof args[0] === 'boolean' ? args[0] : asStr(args[0]); return; }
    if (attr === 'script_phases') { (spec.script_phases ??= []).push(...args.map(String)); return; }

    if (STRING_ATTRS.has(attr)) {
      const v = asStr(args[0]);
      if (v !== undefined) (spec as unknown as Record<string, unknown>)[attr] = v;
      return;
    }
    if (LIST_ATTRS.has(attr)) {
      const list = args.flatMap(flatStrings);
      if (attr === 'swift_versions' || attr === 'default_subspecs') {
        (spec as unknown as Record<string, unknown>)[attr] = list;
        return;
      }
      const target = (platform ? ((spec.platformAttrs ??= {})[platform] ??= {}) : spec) as Record<string, unknown>;
      target[attr] = list;
      return;
    }
    if (HASH_ATTRS.has(attr)) {
      const m = args[0];
      if (!(m instanceof Map)) return;
      const obj: Record<string, unknown> = {};
      for (const [k, v] of m) obj[k] = attr === 'resource_bundles' ? flatStrings(v) : (asStr(v) ?? flatStrings(v).join(' '));
      const target = (platform ? ((spec.platformAttrs ??= {})[platform] ??= {}) : spec) as Record<string, unknown>;
      target[attr] = obj;
      return;
    }
    // other attributes (summary, license, source, ...) are irrelevant for SPM
  }
}

const IMPORTANT: Record<string, true> = {
  source_files: true, exclude_files: true, resources: true, resource_bundles: true, dependency: true,
  vendored_frameworks: true, public_header_files: true, name: true, module_name: true, platform: true, deployment_target: true,
};

class SpecRef {
  constructor(public spec: PodSpec) {}
  read(attr: string): Val {
    if (attr === 'version') return this.spec.version ?? new Unknown('version');
    if (attr === 'name') return this.spec.name;
    if (attr === 'module_name') return this.spec.module_name ?? this.spec.name;
    return new Unknown(`spec.${attr}`);
  }
}

function unwrapUnknown(u: Unknown) { return u.why; }

function asStr(v: Val | undefined): string | undefined {
  if (typeof v === 'string') return v;
  if (v instanceof Sym) return v.name;
  return undefined;
}

function keyOf(v: Val): string {
  return asStr(v) ?? String(v);
}

function flatStrings(v: Val): string[] {
  if (Array.isArray(v)) return v.flatMap(flatStrings);
  const s = asStr(v);
  return s === undefined ? [] : [s];
}

function normPlatform(p: string): PlatformName | undefined {
  const k = p.toLowerCase();
  if (k === 'macos' || k === 'osx') return 'osx';
  if ((PLATFORMS as string[]).includes(k)) return k as PlatformName;
  return undefined;
}

function dedent(s: string): string {
  const lines = s.split('\n');
  const ind = Math.min(...lines.filter(l => l.trim()).map(l => l.match(/^\s*/)![0].length));
  return isFinite(ind) ? lines.map(l => l.slice(ind)).join('\n') : s;
}
