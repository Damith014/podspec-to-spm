#!/usr/bin/env node
// Command-line version of the converter (same engine as the VS Code extension).
// Usage: node podspec2spm.js <folder> [--write] [--force] [--split] [--no-tests] [--no-cocoapods] [--map deps.json] [--report report.md]
import * as fs from 'fs';
import * as path from 'path';
import { convertAll, reportMarkdown, writeResult } from './core/convert';

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const roots = args.filter((a, i) => !a.startsWith('--') && !['--map', '--report'].includes(args[i - 1]));
if (!roots.length) {
  console.log('Usage: podspec2spm <folder> [--write] [--force] [--split] [--no-tests] [--no-cocoapods] [--map deps.json] [--report report.md]');
  process.exit(1);
}
const map = val('--map') ? JSON.parse(fs.readFileSync(val('--map')!, 'utf8')) : {};
const results = convertAll(roots.map(r => path.resolve(r)), {
  subspecMode: flag('--split') ? 'split' : 'merge',
  includeTests: !flag('--no-tests'),
  dependencyMap: map,
}, { useCocoaPods: flag('--no-cocoapods') ? 'never' : 'auto' });

for (const r of results) {
  console.log(`\n=== ${r.dir}`);
  if (!flag('--quiet')) console.log(r.manifest);
  for (const d of r.diagnostics) console.log(`  [${d.severity}] ${d.message}${d.line ? ` (line ${d.line})` : ''}`);
  if (flag('--write')) {
    const w = writeResult(r, flag('--force'));
    for (const f of w.written) console.log(`  wrote ${f}`);
    for (const f of w.skipped) console.log(`  skipped ${f} (exists, use --force)`);
  }
}
const rep = val('--report');
if (rep) fs.writeFileSync(rep, reportMarkdown(results, path.resolve(roots[0])));
