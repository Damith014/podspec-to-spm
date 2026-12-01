import { loadPodspec } from '../src/core/loadPodspec';
for (const f of process.argv.slice(2)) {
  const r = loadPodspec(f, 'never');
  const s = r.spec ? { ...r.spec, lines: undefined } : undefined;
  console.log('=== ' + f.split('/').slice(-2).join('/'));
  console.log(JSON.stringify(s));
  for (const d of r.diagnostics) console.log('  DIAG', d.severity, d.message);
}
