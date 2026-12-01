import * as fs from 'fs';
import * as path from 'path';
import { ConvertOptions, DEFAULT_OPTIONS, Diagnostic, PodSpec } from './model';
import { loadPodspec } from './loadPodspec';
import { ExtraFile, PackageModel, WorkspacePod, planPackage } from './planner';
import { partition, reservedNames, subProducts } from './subspecs';
import { generateManifest } from './generator';

export interface ConvertResult {
  dir: string;
  manifestPath: string;
  manifest: string;
  existing?: string;
  model?: PackageModel;
  extraFiles: ExtraFile[];
  diagnostics: Diagnostic[];
  podspecFiles: string[];
}

export interface LoaderOptions { useCocoaPods: 'auto' | 'always' | 'never'; podPath?: string }

const SKIP = new Set(['.git', 'Pods', 'node_modules', '.build', 'DerivedData', 'Carthage', '.swiftpm']);

export function findPodspecs(root: string, maxDepth = 6): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name) && depth < maxDepth) walk(p, depth + 1); }
      else if (e.isFile() && /\.podspec(\.json)?$/.test(e.name)) out.push(p);
    }
  };
  walk(root, 0);
  // prefer .podspec over .podspec.json of the same pod
  return out.filter(f => !(f.endsWith('.json') && out.includes(f.replace(/\.json$/, '')))).sort();
}

/** Convert every podspec under the given folders. Nothing is written to disk. */
export function convertAll(roots: string[], options: Partial<ConvertOptions> = {}, loader: LoaderOptions = { useCocoaPods: 'auto' }, onlyFiles?: string[]): ConvertResult[] {
  const opts: ConvertOptions = { ...DEFAULT_OPTIONS, ...options };
  const all = [...new Set([...roots.flatMap(r => findPodspecs(r)), ...(onlyFiles ?? []).map(f => path.resolve(f))])];
  const loaded = all.map(file => ({ file, ...loadPodspec(file, loader.useCocoaPods, loader.podPath) }));

  // index of every pod in the workspace (so internal pods link to each other)
  const workspace: WorkspacePod[] = loaded.filter(l => l.spec).map(l => ({
    name: l.spec!.name,
    dir: path.dirname(l.file),
    version: l.spec!.version,
    git: l.spec!.source_git,
    mainProduct: l.spec!.name,
    subProducts: subProducts(partition(l.spec!, opts, reservedNames(loaded.filter(o => o.spec && path.dirname(o.file) === path.dirname(l.file)).map(o => o.spec!))), l.spec!.name),
  }));

  const targets = onlyFiles ? loaded.filter(l => onlyFiles.some(f => path.resolve(f) === path.resolve(l.file))) : loaded;
  const byDir = new Map<string, typeof loaded>();
  for (const l of targets) {
    const d = path.dirname(l.file);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d)!.push(l);
  }
  // when converting a single file, include sibling podspecs from the same folder
  if (onlyFiles) for (const [d, list] of byDir) for (const l of loaded) if (path.dirname(l.file) === d && !list.includes(l)) list.push(l);

  const results: ConvertResult[] = [];
  for (const [dir, list] of byDir) {
    const manifestPath = path.join(dir, 'Package.swift');
    const existing = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : undefined;
    const ok = list.filter(l => l.spec) as { file: string; spec: PodSpec; diagnostics: Diagnostic[] }[];
    const failed = list.filter(l => !l.spec);
    const diagnostics = failed.flatMap(f => f.diagnostics);
    if (!ok.length) {
      results.push({ dir, manifestPath, manifest: '', existing, extraFiles: [], diagnostics, podspecFiles: list.map(l => l.file) });
      continue;
    }
    let model: PackageModel;
    try {
      model = planPackage(dir, ok, workspace, opts);
    } catch (e) {
      diagnostics.push({ severity: 'error', message: `Conversion failed: ${(e as Error).message}`, file: ok[0].file });
      results.push({ dir, manifestPath, manifest: '', existing, extraFiles: [], diagnostics, podspecFiles: list.map(l => l.file) });
      continue;
    }
    if (existing) model.diagnostics.unshift({ severity: 'info', message: 'A Package.swift already exists here. Compare before overwriting.', file: manifestPath });
    results.push({
      dir,
      manifestPath,
      manifest: model.targets.length ? generateManifest(model, opts.swiftToolsVersion) : '',
      existing,
      model,
      extraFiles: model.extraFiles,
      diagnostics: [...diagnostics, ...model.diagnostics],
      podspecFiles: list.map(l => l.file),
    });
  }
  return results;
}

export function writeResult(r: ConvertResult, overwrite: boolean): { written: string[]; skipped: string[] } {
  const written: string[] = [];
  const skipped: string[] = [];
  if (!r.manifest) return { written, skipped };
  // the extra files only make sense together with the new manifest
  if (r.existing !== undefined && !overwrite) return { written, skipped: [r.manifestPath] };
  // fully generated: links left from an earlier conversion would add files that no longer belong
  if (overwrite || r.extraFiles.some(f => f.path.startsWith('SPMSupport/Variants/'))) fs.rmSync(path.join(r.dir, 'SPMSupport', 'Variants'), { recursive: true, force: true });
  { fs.writeFileSync(r.manifestPath, r.manifest); written.push(r.manifestPath); }
  for (const f of r.extraFiles) {
    const p = path.join(r.dir, f.path);
    let exists = false;
    try { fs.lstatSync(p); exists = true; } catch { /* missing */ }
    if (exists && (!overwrite || f.symlinkTo)) { skipped.push(p); continue; }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (f.symlinkTo) {
      const target = path.relative(path.dirname(p), path.join(r.dir, f.symlinkTo));
      try { fs.symlinkSync(target, p); } catch { fs.cpSync(path.join(r.dir, f.symlinkTo), p, { recursive: true }); }
    } else fs.writeFileSync(p, f.content ?? '');
    written.push(p);
  }
  return { written, skipped };
}

export function reportMarkdown(results: ConvertResult[], root?: string): string {
  const relp = (p: string) => (root ? path.relative(root, p) || '.' : p);
  const L: string[] = ['# Podspec → Swift Package conversion report', ''];
  const count = (s: Diagnostic['severity']) => results.reduce((n, r) => n + r.diagnostics.filter(d => d.severity === s).length, 0);
  L.push(`Packages: **${results.length}** · Errors (must fix): **${count('error')}** · Warnings (check): **${count('warning')}** · Info: **${count('info')}**`, '');
  for (const r of results) {
    const e = r.diagnostics.filter(d => d.severity === 'error').length;
    const status = !r.manifest ? '❌ not converted' : e ? `⚠️ converted, ${e} to fix` : '✅ converted';
    L.push(`## ${r.model?.name ?? path.basename(r.dir)} — ${status}`, '');
    L.push(`Folder: \`${relp(r.dir)}\``, '');
    if (r.model) {
      L.push(`Products: ${r.model.products.map(p => `\`${p.name}\``).join(', ') || '—'} · Targets: ${r.model.targets.map(t => `\`${t.name}\``).join(', ')}`, '');
    }
    for (const sev of ['error', 'warning', 'info'] as const) {
      const ds = r.diagnostics.filter(d => d.severity === sev);
      if (!ds.length) continue;
      L.push(`**${sev === 'error' ? 'Must fix' : sev === 'warning' ? 'Check' : 'Notes'}**`, '');
      for (const d of ds) {
        const loc = d.file ? ` (\`${relp(d.file)}${d.line ? `:${d.line}` : ''}\`)` : '';
        L.push(`- ${d.message}${loc}`);
        if (d.fix) L.push('', '  ```', ...d.fix.split('\n').map(x => '  ' + x), '  ```');
      }
      L.push('');
    }
  }
  L.push('## Next steps', '',
    '1. Fix the **Must fix** items, then run **Podspec to SPM: Validate Package.swift**.',
    '2. Build in Xcode: open the folder that holds `Package.swift` (File › Open), pick an iOS simulator, ⌘B.',
    '3. Keep the `.podspec` too, so CocoaPods users still work. Tag a new version (e.g. `git tag 1.2.0`). SPM reads versions from git tags.',
    '4. Remote GitHub packages need network access to resolve. In an offline office, point them at an internal mirror:',
    '   `swift package config set-mirror --original https://github.com/X/Y.git --mirror https://git.company/X/Y.git`', '');
  return L.join('\n');
}
