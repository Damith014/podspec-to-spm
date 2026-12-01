import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { ConvertResult, convertAll, findPodspecs, reportMarkdown, writeResult } from './core/convert';
import { ConvertOptions, DepMapEntry, Diagnostic } from './core/model';

const SCHEME = 'podspec-spm';
let diagnostics: vscode.DiagnosticCollection;
let output: vscode.OutputChannel;
let lastResults: ConvertResult[] = [];
const virtualDocs = new Map<string, string>();

export function activate(ctx: vscode.ExtensionContext) {
  diagnostics = vscode.languages.createDiagnosticCollection('Podspec to SPM');
  output = vscode.window.createOutputChannel('Podspec to SPM');
  ctx.subscriptions.push(diagnostics, output);

  ctx.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    provideTextDocumentContent: uri => virtualDocs.get(uri.toString()) ?? '',
  }));

  ctx.subscriptions.push(
    vscode.commands.registerCommand('podspecToSpm.convertWorkspace', () => run(undefined)),
    vscode.commands.registerCommand('podspecToSpm.convertFile', (uri?: vscode.Uri) => {
      const file = uri?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
      if (!file || !/\.podspec(\.json)?$/.test(file)) {
        vscode.window.showWarningMessage('Open or right-click a .podspec file first.');
        return;
      }
      return run([file]);
    }),
    vscode.commands.registerCommand('podspecToSpm.previewWorkspace', () => run(undefined, true)),
    vscode.commands.registerCommand('podspecToSpm.validate', validate),
    vscode.commands.registerCommand('podspecToSpm.buildXcode', buildXcode),
    vscode.commands.registerCommand('podspecToSpm.showReport', () => openReport(lastResults)),
    vscode.commands.registerCommand('podspecToSpm.addDependencyMapping', addDependencyMapping),
  );
}

export function deactivate() { /* nothing */ }

// ---------------------------------------------------------------------------

function settings() {
  const c = vscode.workspace.getConfiguration('podspecToSpm');
  const opts: Partial<ConvertOptions> = {
    subspecMode: c.get<'merge' | 'split'>('subspecMode', 'merge'),
    dependencyMap: c.get<Record<string, DepMapEntry>>('dependencyMap', {}),
    swiftToolsVersion: c.get<string>('swiftToolsVersion', '5.9'),
    includeTests: c.get<boolean>('includeTests', true),
    generateExportsFile: c.get<boolean>('generateExportsFile', true),
  };
  return {
    opts,
    useCocoaPods: c.get<'auto' | 'always' | 'never'>('useCocoaPods', 'auto'),
    podPath: c.get<string>('podPath', 'pod'),
    swiftPath: c.get<string>('swiftPath', 'swift'),
    overwrite: c.get<boolean>('overwriteExistingPackageSwift', false),
    reviewEach: c.get<boolean>('reviewBeforeWriting', true),
  };
}

function roots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
}

async function run(onlyFiles: string[] | undefined, previewOnly = false) {
  const rs = roots();
  if (!rs.length) { vscode.window.showWarningMessage('Open the folder that contains your pods first (File › Open Folder).'); return; }
  const s = settings();

  const results = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Podspec to SPM: converting…' },
    async () => {
      const files = onlyFiles ?? rs.flatMap(r => findPodspecs(r));
      if (!files.length) return [];
      output.appendLine(`\n[${new Date().toLocaleTimeString()}] Converting ${files.length} podspec(s)…`);
      return convertAll(rs, s.opts, { useCocoaPods: s.useCocoaPods, podPath: s.podPath }, onlyFiles);
    });

  if (!results.length) { vscode.window.showWarningMessage('No .podspec files found in this workspace.'); return; }
  lastResults = results;
  publishDiagnostics(results);
  for (const r of results) output.appendLine(`  ${r.manifest ? '✓' : '✗'} ${r.dir}  (${count(r, 'error')} errors, ${count(r, 'warning')} warnings)`);

  if (previewOnly) {
    for (const r of results.filter(r => r.manifest)) await showDiff(r, true);
    await openReport(results);
    return;
  }

  const convertible = results.filter(r => r.manifest);
  const written: string[] = [];
  const skipped: string[] = [];
  let mode: 'all' | 'each' | undefined;
  if (convertible.length) {
    const errors = convertible.reduce((n, r) => n + count(r, 'error'), 0);
    const pick = !s.reviewEach ? 'Write All' : await vscode.window.showInformationMessage(
      `Generated ${convertible.length} Package.swift file(s)${errors ? ` · ${errors} item(s) need manual fixes (see report)` : ''}. Write them now? Your .podspec files are not changed.`,
      { modal: true },
      'Write All', 'Review Each',
    );
    mode = pick === 'Write All' ? 'all' : pick === 'Review Each' ? 'each' : undefined;
  }
  if (mode) {
    for (const r of convertible) {
      let overwrite = s.overwrite;
      if (mode === 'each' || (r.existing !== undefined && !s.overwrite)) {
        await showDiff(r, false);
        const choice = await vscode.window.showQuickPick(
          [
            { label: r.existing !== undefined ? '$(replace-all) Overwrite Package.swift' : '$(save) Write Package.swift', value: 'write' },
            { label: '$(close) Skip this package', value: 'skip' },
          ],
          { placeHolder: `${path.basename(r.dir)}: ${r.existing !== undefined ? 'a Package.swift already exists' : 'write the new Package.swift?'}`, ignoreFocusOut: true },
        );
        if (choice?.value !== 'write') { skipped.push(r.manifestPath); continue; }
        overwrite = true;
      }
      const w = writeResult(r, overwrite);
      written.push(...w.written);
      skipped.push(...w.skipped);
    }
    output.appendLine(`  Wrote ${written.length} file(s), skipped ${skipped.length}.`);
    written.forEach(f => output.appendLine(`    + ${f}`));
  }
  await openReport(results);
  const errorCount = results.reduce((n, r) => n + count(r, 'error'), 0);
  const msg = mode
    ? `Wrote ${written.filter(f => f.endsWith('Package.swift')).length} Package.swift file(s).${errorCount ? ` ${errorCount} item(s) need manual fixes — see the Problems panel.` : ''}`
    : 'Nothing written. The report shows what would change.';
  const next = await vscode.window.showInformationMessage(msg, 'Validate', 'Open Problems');
  if (next === 'Validate') await validate();
  if (next === 'Open Problems') vscode.commands.executeCommand('workbench.actions.view.problems');
}

const count = (r: ConvertResult, s: Diagnostic['severity']) => r.diagnostics.filter(d => d.severity === s).length;

async function showDiff(r: ConvertResult, preview: boolean) {
  const right = vscode.Uri.parse(`${SCHEME}:${r.manifestPath}.generated.swift?${Date.now()}`);
  virtualDocs.set(right.toString(), r.manifest);
  let left: vscode.Uri;
  if (r.existing !== undefined) left = vscode.Uri.file(r.manifestPath);
  else { left = vscode.Uri.parse(`${SCHEME}:${r.manifestPath}.empty?${Date.now()}`); virtualDocs.set(left.toString(), ''); }
  const title = `${path.basename(r.dir)}/Package.swift ${r.existing !== undefined ? '(current ↔ generated)' : '(new)'}`;
  await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview });
}

function publishDiagnostics(results: ConvertResult[]) {
  diagnostics.clear();
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const r of results) {
    for (const d of r.diagnostics) {
      const file = d.file ?? r.podspecFiles[0];
      const line = Math.max(0, (d.line ?? 1) - 1);
      const vd = new vscode.Diagnostic(new vscode.Range(line, 0, line, 1000), d.message + (d.fix ? `\nFix: ${d.fix.split('\n')[0]}` : ''),
        d.severity === 'error' ? vscode.DiagnosticSeverity.Error : d.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information);
      vd.source = 'Podspec to SPM';
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file)!.push(vd);
    }
  }
  for (const [f, ds] of byFile) diagnostics.set(vscode.Uri.file(f), ds);
}

async function openReport(results: ConvertResult[]) {
  if (!results.length) { vscode.window.showInformationMessage('Run a conversion first.'); return; }
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: reportMarkdown(results, roots()[0]) });
  await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.Beside });
  try { await vscode.commands.executeCommand('markdown.showPreview', doc.uri); } catch { /* markdown preview not available */ }
}

// ---------------------------------------------------------------------------
// Validation: `swift package dump-package` checks the manifest offline (no downloads).

function packageDirs(): string[] {
  const dirs = new Set<string>();
  for (const r of roots()) for (const p of findPodspecs(r)) if (fs.existsSync(path.join(path.dirname(p), 'Package.swift'))) dirs.add(path.dirname(p));
  return [...dirs].sort();
}

function exec(cmd: string, args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise(resolve => {
    execFile(cmd, args, { cwd, timeout: 180_000, maxBuffer: 20 * 1024 * 1024 }, (e, out, err) => {
      const code = e ? ((e as NodeJS.ErrnoException & { code?: number | string }).code === 'ENOENT' ? -1 : (typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 1)) : 0;
      resolve({ code, out: String(out ?? ''), err: String(err ?? '') + (e && !err ? e.message : '') });
    });
  });
}

async function validate() {
  const dirs = packageDirs();
  if (!dirs.length) { vscode.window.showWarningMessage('No Package.swift next to a podspec yet. Convert first.'); return; }
  const s = settings();
  const results: { dir: string; ok: boolean; msg: string }[] = [];
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Validating Package.swift files…', cancellable: false }, async p => {
    for (const dir of dirs) {
      p.report({ message: path.basename(dir) });
      const r = await exec(s.swiftPath, ['package', 'dump-package'], dir);
      if (r.code === -1) { results.push({ dir, ok: false, msg: `"${s.swiftPath}" not found. Install Xcode command line tools or set podspecToSpm.swiftPath.` }); break; }
      let ok = r.code === 0;
      let msg = ok ? 'manifest OK' : (r.err || r.out).trim().split('\n').slice(0, 15).join('\n');
      if (ok) {
        // check every path in the manifest exists
        try {
          const json = JSON.parse(r.out);
          const missing: string[] = [];
          for (const t of json.targets ?? []) {
            const tp = path.join(dir, t.path ?? path.join(t.type === 'test' ? 'Tests' : 'Sources', t.name));
            if (!fs.existsSync(tp)) missing.push(`${t.name}: path ${t.path}`);
            for (const src of t.sources ?? []) if (!fs.existsSync(path.join(tp, src))) missing.push(`${t.name}: source ${src}`);
            for (const res of t.resources ?? []) if (!fs.existsSync(path.join(tp, res.path))) missing.push(`${t.name}: resource ${res.path}`);
            if (t.publicHeadersPath && !fs.existsSync(path.join(tp, t.publicHeadersPath))) missing.push(`${t.name}: publicHeadersPath ${t.publicHeadersPath}`);
          }
          if (missing.length) { ok = false; msg = 'Missing paths:\n' + missing.join('\n'); }
        } catch { /* older toolchains print other formats; dump succeeded anyway */ }
      }
      results.push({ dir, ok, msg });
      addManifestDiagnostics(dir, ok ? '' : msg);
    }
  });
  output.appendLine(`\n[${new Date().toLocaleTimeString()}] Validation (offline: swift package dump-package)`);
  for (const r of results) output.appendLine(`  ${r.ok ? '✓' : '✗'} ${r.dir}\n${r.ok ? '' : r.msg.split('\n').map(l => '      ' + l).join('\n')}`);
  output.show(true);
  const bad = results.filter(r => !r.ok).length;
  if (bad) vscode.window.showErrorMessage(`${bad} of ${results.length} Package.swift file(s) have problems. See the "Podspec to SPM" output.`);
  else vscode.window.showInformationMessage(`All ${results.length} Package.swift file(s) are valid. Next: build one in Xcode (Podspec to SPM: Build with Xcode).`);
}

function addManifestDiagnostics(dir: string, err: string) {
  const file = vscode.Uri.file(path.join(dir, 'Package.swift'));
  if (!err) { diagnostics.set(file, (diagnostics.get(file) ?? []).filter(d => d.source !== 'swift')); return; }
  const ds: vscode.Diagnostic[] = [];
  for (const m of err.matchAll(/Package\.swift:(\d+):(\d+):\s*(error|warning):\s*(.+)/g)) {
    const line = Number(m[1]) - 1;
    const d = new vscode.Diagnostic(new vscode.Range(line, Number(m[2]) - 1, line, 1000), m[4], m[3] === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
    d.source = 'swift';
    ds.push(d);
  }
  if (!ds.length) { const d = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), err.split('\n')[0], vscode.DiagnosticSeverity.Error); d.source = 'swift'; ds.push(d); }
  diagnostics.set(file, ds);
}

async function buildXcode() {
  const dirs = packageDirs();
  if (!dirs.length) { vscode.window.showWarningMessage('No Package.swift next to a podspec yet. Convert first.'); return; }
  const pick = await vscode.window.showQuickPick(dirs.map(d => ({ label: path.basename(d), description: d, dir: d })), { placeHolder: 'Which package to build for iOS Simulator?' });
  if (!pick) return;
  let scheme = pick.label;
  try {
    const text = fs.readFileSync(path.join(pick.dir, 'Package.swift'), 'utf8');
    const products = [...text.matchAll(/\.library\(name:\s*"([^"]+)"/g)].map(m => m[1]);
    const pkgName = /Package\(\s*name:\s*"([^"]+)"/.exec(text)?.[1];
    // several products: only the <Package>-Package scheme builds every subspec
    if (products.length > 1 && pkgName) scheme = `${pkgName}-Package`;
    else if (products.length) scheme = products[0];
  } catch { /* use folder name */ }
  // xcodebuild prefers an .xcodeproj/.xcworkspace in the same folder over the package; the package workspace avoids that
  let workspaceArg = '';
  if (fs.readdirSync(pick.dir).some(f => /\.(xcodeproj|xcworkspace)$/.test(f))) {
    const ws = path.join(pick.dir, '.swiftpm/xcode/package.xcworkspace');
    const data = path.join(ws, 'contents.xcworkspacedata');
    if (!fs.existsSync(data)) {
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(data, '<?xml version="1.0" encoding="UTF-8"?>\n<Workspace version="1.0">\n  <FileRef location="self:"></FileRef>\n</Workspace>\n');
    }
    workspaceArg = '-workspace .swiftpm/xcode/package.xcworkspace ';
  }
  const term = vscode.window.createTerminal({ name: `SPM build: ${pick.label}`, cwd: pick.dir });
  term.show();
  term.sendText(`xcodebuild ${workspaceArg}-scheme '${scheme.replace(/'/g, "'\\''")}' -destination "generic/platform=iOS Simulator" -skipPackagePluginValidation build | grep -E "error:|warning:|BUILD (SUCCEEDED|FAILED)"`);
  vscode.window.showInformationMessage('Building in the terminal. Remote packages (github.com) need network or a mirror to resolve.');
}

async function addDependencyMapping() {
  const pod = await vscode.window.showInputBox({ prompt: 'Pod name as written in the podspec (e.g. MyCompanyCore)', ignoreFocusOut: true });
  if (!pod) return;
  const url = await vscode.window.showInputBox({ prompt: `Git URL of the Swift package for "${pod}" (your internal git is fine)`, placeHolder: 'https://git.company.com/ios/MyCompanyCore.git', ignoreFocusOut: true });
  if (!url) return;
  const product = await vscode.window.showInputBox({ prompt: 'Product (library) name in that package', value: pod.split('/')[0], ignoreFocusOut: true });
  if (!product) return;
  const c = vscode.workspace.getConfiguration('podspecToSpm');
  const map = { ...c.get<Record<string, DepMapEntry>>('dependencyMap', {}) };
  map[pod] = { url, product };
  await c.update('dependencyMap', map, vscode.ConfigurationTarget.Workspace);
  const again = await vscode.window.showInformationMessage(`Saved mapping for "${pod}" in workspace settings.`, 'Convert Again');
  if (again) await run(undefined);
}
