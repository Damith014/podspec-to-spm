import { PackageModel, SPM_PLATFORM, TargetModel, q } from './planner';

export function generateManifest(pkg: PackageModel, toolsVersion: string): string {
  const L: string[] = [];
  L.push(`// swift-tools-version:${toolsVersion}`);
  L.push(`// Generated from ${pkg.podspecFiles.map(f => f.split(/[\\/]/).pop()).join(', ')} by Podspec to SPM. Review before release.`);
  L.push('import PackageDescription');
  L.push('');
  L.push('let package = Package(');
  const top: string[] = [];
  top.push(`    name: ${q(pkg.name)}`);
  if (pkg.defaultLocalization) top.push(`    defaultLocalization: ${q(pkg.defaultLocalization)}`);
  if (pkg.platforms.length) top.push(`    platforms: [\n${pkg.platforms.map(p => `        ${p}`).join(',\n')}\n    ]`);
  top.push(`    products: [\n${pkg.products.map(p => `        .library(name: ${q(p.name)}, targets: [${p.targets.map(q).join(', ')}])`).join(',\n')}\n    ]`);
  if (pkg.dependencies.length) {
    top.push(`    dependencies: [\n${pkg.dependencies.map(d => d.path !== undefined ? `        .package(path: ${q(d.path)})` : `        .package(url: ${q(d.url!)}, ${d.requirement})`).join(',\n')}\n    ]`);
  }
  top.push(`    targets: [\n${pkg.targets.map(target).join(',\n')}\n    ]`);
  L.push(top.join(',\n'));
  L.push(')');
  L.push('');
  return L.join('\n');
}

function target(t: TargetModel): string {
  const ind = '            ';
  if (t.kind === 'binary') return `        .binaryTarget(\n${ind}name: ${q(t.name)},\n${ind}path: ${q(t.path)}\n        )`;
  const args: string[] = [`name: ${q(t.name)}`];
  if (t.dependencies.length) {
    const deps = t.dependencies.map(d => {
      const cond = d.platforms?.length ? `, condition: .when(platforms: [${d.platforms.map(p => '.' + SPM_PLATFORM[p]).join(', ')}])` : '';
      if (d.kind === 'target') return cond ? `.target(name: ${q(d.name)}${cond})` : q(d.name);
      return `.product(name: ${q(d.name)}, package: ${q(d.package)}${cond})`;
    });
    args.push(list('dependencies', deps));
  }
  args.push(`path: ${q(t.path)}`);
  if (t.exclude.length) args.push(list('exclude', t.exclude.map(q)));
  if (t.sources) args.push(list('sources', t.sources.map(q)));
  if (t.resources.length) args.push(list('resources', t.resources.map(r => `.${r.rule}(${q(r.path)})`)));
  if (t.publicHeadersPath) args.push(`publicHeadersPath: ${q(t.publicHeadersPath)}`);
  if (t.cSettings.length) args.push(list('cSettings', unique(t.cSettings)));
  if (t.swiftSettings.length) args.push(list('swiftSettings', unique(t.swiftSettings)));
  if (t.linkerSettings.length) args.push(list('linkerSettings', unique(t.linkerSettings)));
  const fn = t.kind === 'test' ? 'testTarget' : 'target';
  return `        .${fn}(\n${args.map(a => ind + a).join(',\n')}\n        )`;
}

function list(name: string, items: string[]): string {
  if (items.length <= 3 && items.join(', ').length < 70) return `${name}: [${items.join(', ')}]`;
  return `${name}: [\n${items.map(i => `                ${i}`).join(',\n')}\n            ]`;
}

const unique = (a: string[]) => [...new Set(a)];
