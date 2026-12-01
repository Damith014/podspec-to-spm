import { build } from 'esbuild';
const common = { bundle: true, platform: 'node', target: 'node16', format: 'cjs', minify: false, sourcemap: false, logLevel: 'warning' };
await build({ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] });
await build({ ...common, entryPoints: ['src/cli.ts'], outfile: 'dist/cli.js' });
