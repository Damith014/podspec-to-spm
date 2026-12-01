import * as fs from 'fs';
import * as path from 'path';
import picomatch from 'picomatch';

/** files this tool writes; a second conversion must not read them back as pod sources */
const GENERATED = /^(SPMExports\.swift|.*SPMExports\.swift|.*SPMStub\.(m|swift)|Package(@swift-[\d.]+)?\.swift|Package\.resolved)$/;

const IGNORED_DIRS = new Set(['SPMSupport', '.git', '.build', '.swiftpm', 'Pods', 'DerivedData', 'node_modules', 'Carthage', '.github', 'xcuserdata']);

export const SWIFT_EXT = new Set(['swift']);
export const C_SRC_EXT = new Set(['m', 'mm', 'c', 'cc', 'cxx', 'cpp', 'c++', 's', 'S', 'i']);
export const HEADER_EXT = new Set(['h', 'hh', 'hpp', 'hxx', 'ipp', 'tpp', 'inl', 'inc', 'def']);
const SOURCE_GLOB_EXT = '{m,mm,i,c,cc,cxx,cpp,c++,swift,h,hh,hpp,ipp,tpp,hxx,def,inl,inc,s,S}';
const HEADER_GLOB_EXT = '{h,hh,hpp,ipp,tpp,hxx,def,inl,inc}';

export function ext(p: string): string {
  const b = p.split('/').pop()!;
  const i = b.lastIndexOf('.');
  return i <= 0 ? '' : b.slice(i + 1);
}
export const isCode = (p: string) => { const e = ext(p); return SWIFT_EXT.has(e) || C_SRC_EXT.has(e) || HEADER_EXT.has(e); };

export function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

export function commonDir(paths: string[]): string {
  if (!paths.length) return '';
  let parts = dirname(paths[0]).split('/').filter(Boolean);
  for (const p of paths.slice(1)) {
    const d = dirname(p).split('/').filter(Boolean);
    let i = 0;
    while (i < parts.length && i < d.length && parts[i] === d[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.join('/');
}

export function isUnder(p: string, dir: string): boolean {
  return dir === '' || p === dir || p.startsWith(dir + '/');
}

export function rel(from: string, p: string): string {
  if (from === '') return p;
  if (p === from) return '';
  return p.slice(from.length + 1);
}

/** Snapshot of a package directory. Paths are relative, POSIX style. */
export class Tree {
  files: string[] = [];
  dirs = new Set<string>();
  /** directory → direct children */
  childFiles = new Map<string, string[]>();
  childDirs = new Map<string, string[]>();

  constructor(public root: string) {
    this.walk('');
  }

  private walk(relDir: string) {
    const abs = path.join(this.root, relDir);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    const files: string[] = [];
    const dirs: string[] = [];
    for (const e of entries) {
      const r = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name)) continue;
        dirs.push(r);
        this.dirs.add(r);
        this.walk(r);
      } else if (e.isFile()) {
        if (e.name === '.DS_Store' || GENERATED.test(e.name)) continue;
        files.push(r);
        this.files.push(r);
      }
    }
    this.childFiles.set(relDir, files);
    this.childDirs.set(relDir, dirs);
  }

  filesUnder(dir: string): string[] {
    return this.files.filter(f => isUnder(f, dir) && f !== dir);
  }

  /**
   * Expand CocoaPods-style globs.
   * kind 'source': a directory means its direct source files (CocoaPods behaviour).
   * kind 'header': a directory means its direct headers.
   * kind 'exclude': a directory means everything under it.
   * kind 'resource': directories are kept as single items.
   */
  expand(patterns: string[] | undefined, kind: 'source' | 'header' | 'exclude' | 'resource'): { files: string[]; dirs: string[]; unmatched: string[] } {
    const outFiles = new Set<string>();
    const outDirs = new Set<string>();
    const unmatched: string[] = [];
    for (let raw of patterns ?? []) {
      raw = raw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
      // Ruby treats {swift} (no comma) as "swift"; picomatch would read it literally
      raw = raw.replace(/\{([^{},]*)\}/g, '$1');
      if (!raw) continue;
      let pats = [raw];
      if (this.dirs.has(raw)) {
        if (kind === 'resource') { outDirs.add(raw); continue; }
        if (kind === 'source') pats = [`${raw}/*.${SOURCE_GLOB_EXT}`];
        else if (kind === 'header') pats = [`${raw}/*.${HEADER_GLOB_EXT}`];
        else pats = [`${raw}/**/*`];
      }
      let hit = false;
      for (const pat of pats) {
        const m = picomatch(pat.replace(/[()+|]/g, '\\$&'), { nocase: true, dot: false, noextglob: true, nonegate: true });
        for (const f of this.files) if (m(f)) { outFiles.add(f); hit = true; }
        if (kind === 'resource') {
          for (const d of this.dirs) if (m(d)) { outDirs.add(d); hit = true; }
        }
      }
      if (!hit) unmatched.push(raw);
    }
    // a resource dir swallows the files inside it
    const dirsArr = [...outDirs].filter(d => ![...outDirs].some(o => o !== d && isUnder(d, o)));
    const files = [...outFiles].filter(f => !dirsArr.some(d => isUnder(f, d)));
    return { files: files.sort(), dirs: dirsArr.sort(), unmatched };
  }

  /**
   * Smallest list of directories/files (relative to `base`) that covers exactly
   * the `selected` items among the `relevant` files under `base`.
   */
  cover(base: string, selected: Set<string>, relevant: (f: string) => boolean, allowRoot = true): string[] {
    const out: string[] = [];
    const visit = (dir: string) => {
      const under = this.filesUnder(dir).filter(relevant);
      const sel = under.filter(f => selected.has(f));
      if (!sel.length) return;
      if (sel.length === under.length && dir !== base) { out.push(rel(base, dir)); return; }
      for (const f of this.childFiles.get(dir) ?? []) if (selected.has(f) && relevant(f)) out.push(rel(base, f));
      for (const d of this.childDirs.get(dir) ?? []) visit(d);
    };
    const under = this.filesUnder(base).filter(relevant);
    if (allowRoot && under.length && under.every(f => selected.has(f))) return ['.'];
    visit(base);
    return out;
  }
}
