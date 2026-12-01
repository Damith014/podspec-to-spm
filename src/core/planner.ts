// Turns one or more podspecs (in the same folder) into a Swift package model.

import * as fs from 'fs';
import * as path from 'path';
import { ConvertOptions, DepMapEntry, Diagnostic, PLATFORMS, PlatformName, PodSpec, SpecAttrs } from './model';
import { C_SRC_EXT, HEADER_EXT, SWIFT_EXT, Tree, commonDir, dirname, ext, isCode, isUnder, rel } from './fsTree';
import { lookupKnown } from './knownPackages';
import picomatch from 'picomatch';
import { Node, Partition, UnitDef, depNames, partition, reservedNames, sanitize } from './subspecs';

export interface ResourceRule { rule: 'process' | 'copy'; path: string }
export type TargetDep = { kind: 'target'; name: string; platforms?: PlatformName[] } | { kind: 'product'; name: string; package: string; platforms?: PlatformName[] };

export interface TargetModel {
  name: string;
  kind: 'regular' | 'test' | 'binary';
  path: string;
  sources?: string[];
  exclude: string[];
  resources: ResourceRule[];
  publicHeadersPath?: string;
  cSettings: string[];
  swiftSettings: string[];
  linkerSettings: string[];
  dependencies: TargetDep[];
}

export interface PackageDepModel { id: string; url?: string; path?: string; requirement: string }

export interface ExtraFile {
  path: string;
  content?: string;
  /** create a relative symlink pointing here (path relative to package dir) */
  symlinkTo?: string;
  /** target that owns the file; other targets exclude `excludeRoot` if it falls in their source area */
  owner: string;
  excludeRoot: string;
}

export interface ProductModel { name: string; targets: string[] }

export interface PackageModel {
  dir: string;
  name: string;
  platforms: string[];
  defaultLocalization?: string;
  products: ProductModel[];
  dependencies: PackageDepModel[];
  targets: TargetModel[];
  /** extra files to write (relative to dir) */
  extraFiles: ExtraFile[];
  diagnostics: Diagnostic[];
  podspecFiles: string[];
}

/** Other pods found in the workspace, so pods that depend on each other link up. */
export interface WorkspacePod { name: string; dir: string; version?: string; git?: string; mainProduct: string; subProducts?: Record<string, string> }

interface PlatformDep { name: string; reqs: string[]; platforms?: PlatformName[] }

/** everything a target needs, already resolved per subspec */
interface Unit extends UnitDef {
  attrs: SpecAttrs;
  files: string[];
  publicHeaders: Set<string>;
  resources: string[];
  excluded: Set<string>;
  platformFrameworks: { platform: PlatformName; framework: string; weak: boolean }[];
  deps: PlatformDep[];
  /** other units of the same pod */
  edges: Set<Unit>;
  /** product names of units that were merged into this one */
  aliases: string[];
  skipped?: boolean;
  /** alternative build of the same files (country, brand…): gets its own copy of everything through links */
  variant?: boolean;
  /** part of a variant group, the first one included */
  inVariantGroup?: boolean;
}

export const SPM_PLATFORM: Record<PlatformName, string> = { ios: 'iOS', osx: 'macOS', tvos: 'tvOS', watchos: 'watchOS', visionos: 'visionOS' };
const IGNORED_XCCONFIG = new Set(['SUPPORTS_MACCATALYST', 'DERIVE_MACCATALYST_PRODUCT_BUNDLE_IDENTIFIER', 'ENABLE_USER_SCRIPT_SANDBOXING',
  'DEFINES_MODULE', 'APPLICATION_EXTENSION_API_ONLY', 'SWIFT_VERSION', 'CLANG_ENABLE_MODULES', 'SWIFT_INSTALL_OBJC_HEADER',
  'IPHONEOS_DEPLOYMENT_TARGET', 'MACOSX_DEPLOYMENT_TARGET', 'TVOS_DEPLOYMENT_TARGET', 'WATCHOS_DEPLOYMENT_TARGET', 'BUILD_LIBRARY_FOR_DISTRIBUTION',
  'EXCLUDED_ARCHS[sdk=iphonesimulator*]', 'VALID_ARCHS', 'CODE_SIGNING_ALLOWED', 'SKIP_INSTALL', 'ENABLE_BITCODE']);
const PROCESS_DIR_EXT = /\.(xcassets|xcdatamodeld|xcdatamodel|lproj|xcmappingmodel|storyboard|xib|scnassets|xcstrings)$/i;

export function planPackage(dir: string, specs: { file: string; spec: PodSpec; diagnostics: Diagnostic[] }[], workspace: WorkspacePod[], opts: ConvertOptions): PackageModel {
  const tree = new Tree(dir);
  const pkg: PackageModel = {
    dir,
    name: specs.length === 1 ? specs[0].spec.name : path.basename(dir),
    platforms: [],
    products: [],
    dependencies: [],
    targets: [],
    extraFiles: [],
    diagnostics: specs.flatMap(s => s.diagnostics),
    podspecFiles: specs.map(s => s.file),
  };
  const reserved = reservedNames(specs.map(s => s.spec).filter(s => s.name));
  const parts = new Map<string, Partition>(specs.filter(s => s.spec.name).map(s => [s.spec.name, partition(s.spec, opts, reserved)]));
  const podUnits = new Map<string, Unit[]>();
  /** links between pods of this folder; wired after all of them are planned */
  const siblingLinks: { unit: Unit; ref: string; platforms?: PlatformName[]; warn: (m: string) => void }[] = [];
  const unitTargets = new Map<Unit, TargetModel[]>();
  const swiftTargets = new Set<TargetModel>();
  const usedIncludes = new Set<string>();
  const exportsOf = new Map<string, Map<string, boolean>>(); // Swift target → modules to re-export (value: guard with canImport)
  const platformMap: Partial<Record<PlatformName, string>> = {};

  for (const { file, spec } of specs) {
    const d = (severity: Diagnostic['severity'], message: string, extra: Partial<Diagnostic> = {}) =>
      pkg.diagnostics.push({ severity, message, file, ...extra });
    const lineOf = (attr: string) => spec.lines?.[attr];

    if (!spec.name) { d('error', 'Podspec has no name; skipped.'); continue; }
    const moduleName = sanitize(spec.module_name ?? spec.name);

    // platforms: highest deployment target per platform
    const plats = { ...(spec.platforms ?? {}) };
    if (!Object.keys(plats).length) for (const s of spec.subspecs ?? []) Object.assign(plats, s.platforms ?? {});
    for (const p of Object.keys(plats) as PlatformName[]) if (!plats[p]) delete plats[p];
    for (const [p, v] of Object.entries(plats) as [PlatformName, string | null][]) {
      if (!v) continue;
      if (!platformMap[p] || cmpVer(v, platformMap[p]!) > 0) platformMap[p] = v;
    }

    if (spec.prepare_command) d('error', '`prepare_command` has no SPM equivalent. Run that step by hand or commit its output.', { line: lineOf('prepare_command') });
    if (spec.script_phases?.length) d('error', '`script_phases` have no SPM equivalent (a build tool plugin may replace them).', { line: lineOf('script_phases') });
    if (spec.swift_versions?.length && spec.swift_versions.every(v => cmpVer(v, '5') < 0)) d('warning', `Swift ${spec.swift_versions.join(', ')} is below 5. SPM with tools ${opts.swiftToolsVersion} builds in Swift 5 mode.`);

    if (spec.source_tag && !/^v?\d+\.\d+\.\d+$/.test(spec.source_tag)) d('warning', `Git tag "${spec.source_tag}" is not a version SPM can use. Also push a plain tag: git tag ${normVersion(spec.version ?? '1.0.0', 3)}. (A repo holding several pods needs one repo per package, since they would share tags.)`, { line: lineOf('source') });

    // ---- build units ----
    for (const s of spec.subspecs ?? []) for (const [p, v] of Object.entries(s.platforms ?? {}) as [PlatformName, string | null][]) {
      const rootV = spec.platforms?.[p];
      if (v && rootV && cmpVer(v, rootV) > 0) d('info', `Subspec "${s.name}" needs ${SPM_PLATFORM[p]} ${v} but the package minimum is ${rootV}. Its code must use @available checks (or raise the package minimum).`, { line: s.lines?.name });
    }
    const part = parts.get(spec.name)!;
    const pubAll = allCodeFiles();
    const units = part.units.map(u => resolveUnit(u));
    const closureUnits = (p: string): Unit[] => [...new Set(part.closure(p).map(x => units.find(u => !u.isTest && u.nodes.some(n => n.path === x))).filter((u): u is Unit => !!u))];
    podUnits.set(spec.name, units);

    // Subspecs that compile the same files without depending on each other are alternatives (TH/SG/…).
    // Sharing one compiled copy would put the first one's code into all others, so each gets its own.
    const selfNodes = (u: Unit): Node[] => {
      const all = new Map(part.units.flatMap(x => (x.isTest ? [] : x.nodes)).map(n => [n.path, n] as const));
      const out = new Set<Node>();
      const go = (n: Node | undefined) => {
        if (!n || out.has(n)) return;
        out.add(n);
        for (let a: Node | undefined = n; a; a = a.parent) {
          out.add(a);
          for (const ref of depNames(a.spec)) {
            const [base, ...rest] = ref.split('/');
            if (base === spec.name && rest.length) part.closure(rest.join('/')).forEach(p => go(all.get(p)));
          }
        }
      };
      u.nodes.forEach(go);
      return [...out];
    };
    const code = (u: Unit) => u.files.filter(f => !HEADER_EXT.has(ext(f)));
    const needs = (a: Unit, b: Unit, shared: string[]) => {
      const others = selfNodes(a).filter(n => b.nodes.includes(n) && !a.nodes.includes(n) && n.path);
      return others.some(n => tree.expand(n.spec.source_files, 'source').files.some(f => shared.includes(f)));
    };
    const candidates = units.filter(u => !u.isTest && !u.umbrella);
    // the main target keeps the real files; the others are linked copies
    candidates.sort((a, b) => Number(b.isMain) - Number(a.isMain));
    candidates.forEach((u, i) => {
      for (const first of candidates.slice(0, i)) {
        const shared = code(u).filter(f => first.files.includes(f));
        if (!shared.length || needs(u, first, shared) || needs(first, u, shared)) continue;
        u.variant = u.inVariantGroup = first.inVariantGroup = true;
        if (!first.isMain) first.variant = true; // only the main target already holds everything it needs
      }
    });
    const group = units.filter(u => u.inVariantGroup);
    for (const u of units) {
      if (!u.variant) continue;
      const full = resolveUnit({ ...u, nodes: selfNodes(u) });
      const i = units.indexOf(u);
      const own = u.nodes;
      Object.assign(units[i], full, { nodes: own, variant: true, inVariantGroup: true, allNodes: full.nodes });
    }
    if (group.length) {
      d('warning', `${group.map(labelOf).join(', ')} are alternative builds of the same files, so each became a complete target of its own: ${group.map(u => u.name).join(', ')}. An app must link and import only one of them.`, {
        line: group[0].line, fix: `#if canImport(${group[1].name})\nimport ${group[1].name}\n#else\nimport ${group[0].name}\n#endif` });
      for (const u of group) {
        const named = u.files.filter(f => /@objc\s*\(\s*\w+\s*\)\s*(?:@?\w+\s+)*class\b|@implementation\s+\w+\s*$/m.test(readSmall(path.join(dir, f)) ?? ''));
        if (named.length) d('info', `${u.name}: ${named.length} file(s) define ObjC classes. Linking two variants in one app would give duplicate classes.`, { line: u.line });
        if (u.name !== moduleName) {
          const ui = u.resources.flatMap(r => (tree.dirs.has(r) ? tree.filesUnder(r) : [r])).filter(f => /\.(xib|storyboard)$/i.test(f) && (readSmall(path.join(dir, f)) ?? '').includes(`customModule="${moduleName}"`));
          if (ui.length) d('error', `${u.name}: ${ui.length} xib/storyboard file(s) name the module "${moduleName}" (first: ${ui[0]}); at runtime the class is in "${u.name}".`, { line: u.line, fix: 'In Interface Builder clear Module and tick "Inherit Module From Target".' });
        }
      }
    }

    // a file can be compiled into one target only: the first target keeps it, the other one depends on it
    const owner = new Map<string, Unit>();
    for (const u of units) {
      if (u.isTest || !u.files.length) continue;
      if (u.variant) { for (const f of u.files) if (!owner.has(f) && u === group[0]) owner.set(f, u); continue; }
      const shared = u.files.filter(f => owner.has(f));
      for (const f of u.files) if (!owner.has(f)) owner.set(f, u);
      if (!shared.length) continue;
      u.files = u.files.filter(f => owner.get(f) === u);
      if (!u.files.some(f => !HEADER_EXT.has(ext(f)))) {
        u.skipped = true;
        u.files = [];
        d('warning', `Subspec "${labelOf(u)}" compiles the same files as another subspec (usually with other flags or libraries). SPM can't build one file twice in a package, so it has no product. Use a define or a separate package.`, { line: u.line });
      } else {
        for (const f of shared) u.edges.add(owner.get(f)!);
        d('info', `${u.name}: ${shared.length} file(s) are also used by ${[...new Set(shared.map(f => owner.get(f)!.name))].join(', ')}; they are compiled there and ${u.name} depends on it.`, { line: u.line });
      }
    }

    // edges between the targets of this pod
    for (const u of units) {
      if (u.skipped) continue;
      const add = (x: Unit | undefined) => { if (x && x !== u && !x.skipped && !x.isTest && !x.umbrella) u.edges.add(x); };
      if (u.umbrella) { closureUnits('').forEach(add); continue; }
      if (u.variant) continue; // complete on its own
      for (const n of u.nodes) for (let a: Node | undefined = n; a; a = a.parent) {
        if (a !== n) units.filter(x => x.nodes.includes(a!) && hasContent(x)).forEach(add); // subspecs inherit their parent's files
        for (const ref of depNames(a.spec)) {
          const [base, ...rest] = ref.split('/');
          if (base !== spec.name) continue;
          const sub = rest.join('/');
          if (!sub && !u.isTest) units.filter(x => x.nodes.some(y => !y.path)).forEach(add);
          else {
            const found = closureUnits(sub);
            if (!found.length) d('warning', `${u.name}: depends on "${ref}", but that subspec doesn't exist.`, { line: u.line });
            found.forEach(add);
          }
        }
      }
      if (u.isTest) {
        const main = units.find(x => x.isMain);
        if (main && !closureUnits(u.testOf ?? '').some(x => x.variant)) u.edges.add(main);
        closureUnits(u.testOf ?? '').forEach(add);
      } else if (!hasContent(u)) {
        for (const n of u.nodes) closureUnits(n.path).forEach(add); // a pure group stands for its nested subspecs
      }
    }

    // SPM forbids dependency cycles, CocoaPods doesn't: targets in a cycle become one target
    for (;;) {
      const a = units.find(u => !u.isTest && [...u.edges].some(e => reaches(e, u)));
      if (!a) break;
      const loop = units.filter(u => !u.isTest && (u === a || (reaches(a, u) && reaches(u, a))));
      const keep = loop.find(u => u.isMain) ?? loop[0];
      d('warning', `${loop.map(labelOf).join(', ')} depend on each other (circular). They were merged into one target "${keep.name}".`, { line: keep.line });
      for (const o of loop) if (o !== keep) {
        for (const e of o.edges) keep.edges.add(e);
        for (const u of units) if (u.edges.delete(o)) u.edges.add(keep);
        absorbUnit(keep, o);
        units.splice(units.indexOf(o), 1);
      }
      keep.edges.delete(keep);
      loop.forEach(o => keep.edges.delete(o));
    }

    // side subspecs that declare nothing usually still rely on the main code
    const mainUnit = units.find(u => u.isMain);
    if (mainUnit && !mainUnit.umbrella && hasContent(mainUnit)) {
      for (const u of units) if (u !== mainUnit && !u.isTest && !u.skipped && !u.variant && hasContent(u) && !u.edges.size && !reaches(mainUnit, u)) u.edges.add(mainUnit);
    }

    const empty = new Set<Unit>();
    for (const u of units) {
      if (u.skipped) continue;
      const targets = planUnit(u);
      unitTargets.set(u, targets);
      if (!targets.length) empty.add(u);
    }
    // targets without sources: groups, dependency-only subspecs, the umbrella
    for (const u of units) {
      if (!empty.has(u) || u.isTest) continue;
      const links = [...u.edges].filter(e => unitTargets.get(e)?.length || empty.has(e));
      if (!links.length && !u.deps.some(x => x.name.split('/')[0] !== spec.name)) {
        if (u.isMain && !units.some(x => x !== u && !x.isTest && hasContent(x))) d('error', `${u.name}: no source files found. Check source_files paths.`, { line: lineOf('source_files') });
        else if (u.isMain) d('info', `"${spec.name}" has no default code (default_subspecs is :none). Use one of its subspec products.`);
        continue;
      }
      // root deps are inherited by the subspecs, so a root without files needs no target of its own
      if (!u.isMain && u.nodes.length === 1 && u.nodes[0].path === '') continue;
      const t = stub(u);
      unitTargets.set(u, [t]);
      pkg.targets.push(t);
      addExternalDeps(u, [t]);
    }

    for (const u of units) {
      const ts = unitTargets.get(u) ?? [];
      if (u.isTest || !ts.length) continue;
      const regular = ts.filter(t => t.kind !== 'binary').map(t => t.name);
      const names = regular.length ? regular : ts.map(t => t.name);
      const list = [u.isMain ? spec.name : u.name, ...u.aliases];
      for (const n of list) if (!(opts.subspecMode === 'split' && n === `${moduleName}Root`) && !pkg.products.some(p => p.name === n)) pkg.products.push({ name: n, targets: names });
    }

    for (const u of units) for (const e of u.edges) link(u, e);
    if (opts.subspecMode === 'split') for (const u of units) {
      if (u.isTest && u.files.some(f => /@testable\s+import/.test(readSmall(path.join(dir, f)) ?? ''))) d('warning', `${u.name}: \`@testable import ${moduleName}\` can't see internals of the split subspec modules. Import them with @testable too.`, { line: u.line });
    }

    // `Pod.Type` needs a module called Pod, which split subspecs can't depend on
    const isSplit = opts.subspecMode === 'split' && !part.units.some(u => u.isMain && !u.umbrella);
    for (const u of units) {
      if (u.isTest || u.umbrella || !(isSplit || (u.variant && u.name !== moduleName))) continue;
      const re = new RegExp(`(?<![\\w.])${escapeRe(moduleName)}\\.[A-Za-z_]`);
      const hits = u.files.filter(f => SWIFT_EXT.has(ext(f)) && (readSmall(path.join(dir, f)) ?? '').split('\n').some(l => re.test(l.replace(/\/\/.*$/, '').replace(/"[^"]*"/g, '""')) && !/^\s*import\s/.test(l)));
      if (hits.length) d('error', `${u.name}: ${hits.length} Swift file(s) write "${moduleName}.Something" (first: ${hits[0]}). Its code is in module "${u.name}", so this doesn't compile.`, {
        line: u.line, fix: `${u.variant ? '' : 'Use merge mode (podspecToSpm.subspecMode), or '}remove the "${moduleName}." prefix.` });
    }

    function labelOf(u: Unit) { return u.nodes.map(n => n.path || spec.name).join(', '); }
    function hasContent(u: Unit) { return u.files.length > 0 || !!u.attrs.vendored_frameworks?.length; }
    function reaches(from: Unit, to: Unit, seen = new Set<Unit>()): boolean {
      if (from === to) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return [...from.edges].some(e => reaches(e, to, seen));
    }

    function absorbUnit(into: Unit, u: Unit) {
      into.nodes = [...into.nodes, ...u.nodes];
      into.files = [...new Set([...into.files, ...u.files])];
      u.publicHeaders.forEach(h => into.publicHeaders.add(h));
      into.resources = [...new Set([...into.resources, ...u.resources])];
      mergeAttrs(into.attrs, u.attrs);
      into.platformFrameworks.push(...u.platformFrameworks);
      for (const x of u.deps) if (!into.deps.some(y => y.name === x.name)) into.deps.push(x);
      into.aliases.push(u.name, ...u.aliases);
    }

    /** files and settings of one target, following CocoaPods inheritance (root → parent → subspec) */
    function resolveUnit(def: UnitDef): Unit {
      const u: Unit = { ...def, nodes: [...def.nodes], attrs: {}, files: [], publicHeaders: new Set(), resources: [], excluded: new Set(), platformFrameworks: [], deps: [], edges: new Set(), aliases: [] };
      const settingsDone = new Set<Node>();
      const supported = Object.keys(spec.platforms ?? {}) as PlatformName[];
      const files = new Set<string>();
      const resources = new Set<string>();
      for (const n of u.nodes) {
        const chain: Node[] = [];
        for (let a: Node | undefined = n; a; a = a.parent) chain.unshift(a);
        // per spec in the chain: its own lists, plus those of the platforms the pod supports
        const listsOf = (s: PodSpec, k: 'source_files' | 'exclude_files' | 'public_header_files' | 'private_header_files' | 'project_header_files' | 'resources') => {
          const out = [...(s[k] ?? [])];
          for (const [p, pa] of Object.entries(s.platformAttrs ?? {}) as [PlatformName, SpecAttrs][]) {
            if (supported.length && !supported.includes(p)) continue;
            if (k === 'exclude_files' && supported.length !== 1) continue; // would remove the file everywhere
            out.push(...(pa[k] ?? []));
          }
          return out;
        };
        const all = (k: Parameters<typeof listsOf>[1]) => chain.flatMap(c => listsOf(c.spec, k));
        const exc = new Set(tree.expand(all('exclude_files'), 'exclude').files);
        exc.forEach(x => u.excluded.add(x));
        const src = tree.expand(listsOf(n.spec, 'source_files'), 'source');
        for (const x of src.unmatched) d('warning', `${u.name}: source_files pattern "${x}" matches no files.`, { line: n.spec.lines?.source_files ?? u.line });
        const own = src.files.filter(f => !exc.has(f));
        own.forEach(f => files.add(f));
        const pubPat = all('public_header_files');
        const priv = new Set(tree.expand([...all('private_header_files'), ...all('project_header_files')], 'header').files);
        const pubSet = pubPat.length ? new Set(tree.expand(pubPat, 'header').files) : undefined;
        for (const h of own) if (HEADER_EXT.has(ext(h)) && !priv.has(h) && (!pubSet || pubSet.has(h))) u.publicHeaders.add(h);

        const bundles = [n.spec.resource_bundles, ...(Object.entries(n.spec.platformAttrs ?? {}) as [PlatformName, SpecAttrs][]).filter(([p]) => !supported.length || supported.includes(p)).map(([, a]) => a.resource_bundles)];
        const res = tree.expand([...listsOf(n.spec, 'resources'), ...bundles.flatMap(b => Object.values(b ?? {}).flat())], 'resource');
        for (const x of res.unmatched) d('warning', `${u.name}: resource pattern "${x}" matches nothing.`, { line: n.spec.lines?.resource_bundles ?? n.spec.lines?.resources ?? u.line });
        for (const r of [...res.dirs, ...res.files]) if (!exc.has(r)) resources.add(r);

        for (const c of chain) {
          if (settingsDone.has(c)) continue;
          settingsDone.add(c);
          const { source_files, exclude_files, public_header_files, private_header_files, project_header_files, resources: _r, resource_bundles, vendored_frameworks, vendored_libraries, dependencies, user_target_xcconfig, ...settings } = c.spec;
          void source_files; void exclude_files; void public_header_files; void private_header_files; void project_header_files; void _r;
          mergeAttrs(u.attrs, c === n || u.nodes.includes(c) ? { ...settings, resource_bundles, vendored_frameworks, vendored_libraries, user_target_xcconfig } : settings);
          for (const [name, reqs] of Object.entries(dependencies ?? {})) addDep(name, reqs);
          for (const [p, pa] of Object.entries(c.spec.platformAttrs ?? {}) as [PlatformName, SpecAttrs][]) {
            if (supported.length && !supported.includes(p)) continue;
            for (const fw of pa.frameworks ?? []) u.platformFrameworks.push({ platform: p, framework: fw, weak: false });
            for (const fw of pa.weak_frameworks ?? []) u.platformFrameworks.push({ platform: p, framework: fw, weak: true });
            for (const [name, reqs] of Object.entries(pa.dependencies ?? {})) addDep(name, reqs, supported.length === 1 ? undefined : p);
            const mine = c === n || u.nodes.includes(c);
            const rest: SpecAttrs = { libraries: pa.libraries, compiler_flags: pa.compiler_flags, pod_target_xcconfig: pa.pod_target_xcconfig, xcconfig: pa.xcconfig, requires_arc: pa.requires_arc,
              ...(mine ? { vendored_frameworks: pa.vendored_frameworks, vendored_libraries: pa.vendored_libraries, resource_bundles: pa.resource_bundles } : {}) };
            mergeAttrs(u.attrs, rest);
            if (!mine || supported.length === 1) continue;
            const used = Object.entries({ ...rest, source_files: pa.source_files, resources: pa.resources }).filter(([, v]) => v !== undefined).map(([k]) => k);
            if (used.length) d('warning', `${u.name}: ${p}-only settings (${used.join(', ')}) were applied to all platforms. Guard ${p}-only code with #if os(...).`, { line: c.spec.lines?.name });
            if (pa.exclude_files?.length) d('warning', `${u.name}: files excluded only on ${p} are kept; SPM can't exclude files per platform. Guard them with #if os(...).`, { line: c.spec.lines?.name });
          }
        }
      }
      u.files = [...files];
      u.resources = [...resources].filter(r => ![...resources].some(o => o !== r && isUnder(r, o)));
      return u;

      function addDep(name: string, reqs: string[], p?: PlatformName) {
        const have = u.deps.find(x => x.name === name);
        if (!have) u.deps.push({ name, reqs, platforms: p && [p] });
        else if (!p) { have.platforms = undefined; if (reqs.length) have.reqs = reqs; }
        else if (have.platforms && !have.platforms.includes(p)) have.platforms.push(p);
      }
    }

    function stub(u: Unit): TargetModel {
      const p = `SPMSupport/${u.name}`;
      const file = `${p}/${u.name}SPMStub.swift`;
      pkg.extraFiles.push({ path: file, owner: u.name, excludeRoot: 'SPMSupport', content: `// Generated by Podspec to SPM. "${u.isMain ? spec.name : labelOf(u)}" has no code of its own; it only groups other targets.\n` });
      return { name: u.name, kind: 'regular', path: p, exclude: [], resources: [], cSettings: [], swiftSettings: [], linkerSettings: [], dependencies: [] };
    }

    function allCodeFiles(): string[] { return tree.files.filter(f => C_SRC_EXT.has(ext(f)) || HEADER_EXT.has(ext(f))); }

    // ------------------------------------------------------------------
    function planUnit(unit: Unit): TargetModel[] {
      const a = unit.attrs;
      const uline = unit.line;
      const files = unit.files;
      const excluded = unit.excluded;
      const swift = files.filter(f => SWIFT_EXT.has(ext(f)));
      const csrc = files.filter(f => C_SRC_EXT.has(ext(f)));
      const headers = files.filter(f => HEADER_EXT.has(ext(f)));
      const out: TargetModel[] = [];
      let stubFile: string | undefined;

      // binary frameworks
      const binaries: TargetModel[] = [];
      for (const vf of a.vendored_frameworks ?? []) {
        const items = tree.expand([vf], 'resource');
        const found = [...items.dirs, ...items.files];
        if (!found.length) { d('warning', `${unit.name}: vendored framework "${vf}" not found.`, { line: uline ?? lineOf('vendored_frameworks') }); continue; }
        for (const fw of found) {
          if (/\.xcframework$/i.test(fw)) {
            let name = sanitize(path.basename(fw).replace(/\.xcframework$/i, ''));
            if ((swift.length || csrc.length || headers.length) ? part.units.some(x => x.name === name || `${x.name}ObjC` === name) : part.units.some(x => x.name === name && x.name !== unit.name)) name += 'Binary';
            const t: TargetModel = { name, kind: 'binary', path: fw, exclude: [], resources: [], cSettings: [], swiftSettings: [], linkerSettings: [], dependencies: [] };
            const old = pkg.targets.find(x => x.name === name && x.kind === 'binary');
            if (!old) pkg.targets.push(t);
            binaries.push(old ?? t);
          } else if (/\.framework$/i.test(fw)) {
            d('error', `${unit.name}: "${fw}" is a .framework. SPM needs an .xcframework.`, {
              line: uline ?? lineOf('vendored_frameworks'),
              fix: `xcodebuild -create-xcframework -framework ${fw} -output ${fw.replace(/\.framework$/i, '.xcframework')}  (split fat binaries first with lipo if needed)`,
            });
          }
        }
      }
      for (const vl of a.vendored_libraries ?? []) d('error', `${unit.name}: vendored library "${vl}" (.a) needs to be wrapped in an .xcframework for SPM.`, { line: uline ?? lineOf('vendored_libraries'), fix: 'xcodebuild -create-xcframework -library lib.a -headers include/ -output Lib.xcframework' });

      if (!swift.length && !csrc.length) {
        if (headers.length) {
          const file = path.posix.join(commonDir(headers), `${unit.name}SPMStub.m`);
          pkg.extraFiles.push({ path: file, owner: unit.name, excludeRoot: file, content: '// Generated by Podspec to SPM. SPM needs one source file in a header-only target.\n' });
          stubFile = path.posix.basename(file);
          d('info', `${unit.name}: header-only, so an empty ${stubFile} was added.`, { line: uline });
        } else if (!binaries.length) {
          return [];
        } else {
          if (!unit.edges.size && !unit.deps.length) return binaries;
          const t = stub(unit);
          for (const b of binaries) { t.dependencies.push({ kind: 'target', name: b.name }); reexport(t.name, b.name, true); }
          pkg.targets.push(t);
          addExternalDeps(unit, [t]);
          return [t];
        }
      }

      const mixed = swift.length > 0 && csrc.length > 0;
      const groups: { name: string; files: string[]; lang: 'swift' | 'c' }[] = [];
      if (mixed) {
        const objcName = `${unit.name}ObjC`;
        groups.push({ name: objcName, files: [...csrc, ...headers], lang: 'c' });
        groups.push({ name: unit.name, files: swift, lang: 'swift' });
        d('error', `${unit.name}: Swift and Objective-C in one pod. SPM can't mix them in one target, so it was split into "${unit.name}" (Swift) and "${objcName}" (ObjC).`, {
          line: uline ?? lineOf('source_files'),
          fix: `In Swift files that use ObjC types add:\n#if SWIFT_PACKAGE\nimport ${objcName}\n#endif\nObjC code can't import "${unit.name}-Swift.h" under SPM — move that logic to Swift or into the ObjC target.`,
        });
      } else if (swift.length) {
        groups.push({ name: unit.name, files: swift, lang: 'swift' });
        if (headers.length) d('info', `${unit.name}: ${headers.length} header file(s) in a Swift-only pod were ignored (umbrella headers aren't needed in SPM).`, { line: uline });
      } else {
        groups.push({ name: unit.name, files: [...csrc, ...headers], lang: 'c' });
      }

      // resources
      const bundleNames = Object.keys(a.resource_bundles ?? {});
      if (bundleNames.length > 1) d('warning', `${unit.name}: ${bundleNames.length} resource bundles (${bundleNames.join(', ')}) become one bundle (Bundle.module) in SPM.`, { line: uline ?? lineOf('resource_bundles') });
      const resItems = unit.resources;
      // all processed resources land in one flat bundle (localized ones per language)
      const places = new Map<string, string[]>();
      for (const r of resItems) {
        const list = tree.dirs.has(r) && PROCESS_DIR_EXT.test(r) && /\.lproj$/i.test(r) ? tree.filesUnder(r) : [r];
        for (const f of list) {
          const key = /\.lproj$/i.test(dirname(f)) ? `${path.posix.basename(dirname(f))}/${path.posix.basename(f)}` : path.posix.basename(f);
          if (!/\.xcassets$/i.test(f)) places.set(key.toLowerCase(), [...(places.get(key.toLowerCase()) ?? []), f]);
        }
      }
      for (const same of places.values()) if (same.length > 1) d('error', `${unit.name}: resources with the same name can't be in one SPM bundle: ${same.join(', ')}. Rename one (and its table name in code).`, { line: uline ?? lineOf('resources') });
      const resOwner = groups.find(g => g.lang === 'swift') ?? groups[0];

      for (const g of groups) {
        const gfiles = new Set(g.files);
        const myRes = g === resOwner ? resItems : [];
        const all = [...g.files, ...myRes.map(r => (tree.dirs.has(r) ? r + '/x' : r))];
        const tpath = commonDir(all);
        const t: TargetModel = {
          name: g.name,
          kind: unit.isTest ? 'test' : 'regular',
          path: tpath || '.',
          exclude: [],
          resources: [],
          cSettings: [],
          swiftSettings: [],
          linkerSettings: [],
          dependencies: [],
        };
        // sources: cover exactly our files among all code files under the path
        // a folder holding resources must not be listed whole, SPM would see those files twice
        const isRes = (f: string) => myRes.some(r => isUnder(f, r));
        const cov = tree.cover(tpath, gfiles, f => isCode(f) || (myRes.length > 0 && isRes(f)), !myRes.length || tree.filesUnder(tpath).filter(isCode).every(f => gfiles.has(f)));
        if (!tree.filesUnder(tpath).filter(isCode).every(f => gfiles.has(f))) t.sources = cov;
        if (stubFile && t.sources) t.sources.push(stubFile);
        // resources
        for (const r of myRes) {
          const isDir = tree.dirs.has(r);
          const rule: ResourceRule['rule'] = isDir && !PROCESS_DIR_EXT.test(r) ? 'copy' : 'process';
          t.resources.push({ rule, path: rel(tpath, r) });
          if (/\.lproj(\/|$)/i.test(r)) pkg.defaultLocalization ??= 'en';
        }
        // exclude non-code files inside the source area so SPM doesn't warn or auto-bundle them
        const resSet = new Set(myRes);
        const stray = new Set<string>();
        for (const f of tree.filesUnder(tpath)) if (!gfiles.has(f) && ![...resSet].some(r => isUnder(f, r)) && (!isCode(f) || !!t.sources)) stray.add(f);
        if (stray.size) {
          // a folder is excluded whole only when *every* file in it is stray
          const ex = tree.cover(tpath, stray, () => true, false);
          t.exclude = ex;
        }
        // headers
        if (g.lang === 'c') {
          const hdrs = g.files.filter(f => HEADER_EXT.has(ext(f)));
          const pub = hdrs.filter(h => unit.publicHeaders.has(h));
          const ns = a.header_dir ?? spec.header_dir ?? spec.name;
          const selfImports = usesFrameworkImports(pubAll, ns);
          if (pub.length && !unit.isTest) { // SPM test targets have no public headers
            const pd = commonDir(pub);
            const headersOnDisk = tree.filesUnder(pd).filter(f => HEADER_EXT.has(ext(f)));
            const clean = pd !== '' && isUnder(pd, tpath) && headersOnDisk.every(h => pub.includes(h)) && !selfImports && !(a.header_dir ?? spec.header_dir);
            if (clean) {
              t.publicHeadersPath = rel(tpath, pd) || '.';
            } else {
              // standard SPM layout: <path>/include/<Pod>/<Header>.h as symlinks to the real headers.
              // Makes #import <Pod/Header.h> work and keeps unrelated headers private.
              const free = (n: string) => { const p = tpath ? `${tpath}/${n}` : n; return !usedIncludes.has(p) && !tree.filesUnder(p).length; };
              const inc = ['include', 'spm_include', `include_${g.name}`].find(free) ?? `spm_include_${g.name}`;
              const incRoot = tpath ? `${tpath}/${inc}` : inc;
              usedIncludes.add(incRoot);
              const seen = new Map<string, string>();
              for (const h of pub) {
                const b = path.posix.basename(h);
                if (seen.has(b)) { d('warning', `${g.name}: two public headers named ${b} (${seen.get(b)}, ${h}); only the first is public.`, { line: uline }); continue; }
                seen.set(b, h);
                pkg.extraFiles.push({ path: `${incRoot}/${ns}/${b}`, symlinkTo: h, owner: g.name, excludeRoot: incRoot });
              }
              // public headers of other subspecs may say #import "Header.h"; consumers only see include/ itself
              for (const [b, h] of seen) {
                if (![...seen.keys()].some(x => quotedElsewhere(unit, x))) continue;
                if (ns === g.name && seen.has(`${g.name}.h`)) { d('warning', `${g.name}: another subspec's public header imports "${b}" by plain name. Write #import <${ns}/${b}> there, or SPM users can't find it.`, { line: uline }); continue; }
                pkg.extraFiles.push({ path: `${incRoot}/${b}`, symlinkTo: h, owner: g.name, excludeRoot: incRoot });
              }
              t.publicHeadersPath = inc;
              const globHit = unit.nodes.flatMap(n => n.spec.source_files ?? []).some(p => picomatch(p.replace(/\{([^{},]*)\}/g, '$1'), { nocase: true })(`${incRoot}/${ns}/x.h`));
              if (globHit) d('warning', `${g.name}: the new ${incRoot}/ header links match your podspec's source_files, so CocoaPods would see each header twice.`, {
                line: uline ?? lineOf('source_files'),
                fix: `Add to the podspec: s.exclude_files = '${incRoot}'  (or ss.exclude_files inside the subspec)`,
              });
            }
          }
          const hdirs = [...new Set(hdrs.map(dirname))].map(x => rel(tpath, x)).filter(x => x !== t.publicHeadersPath).map(x => x || '.');
          for (const h of hdirs.sort()) t.cSettings.push(`.headerSearchPath(${q(h)})`);
          if (a.requires_arc === false) d('error', `${g.name}: requires_arc = false needs -fno-objc-arc, which SPM only allows through unsafeFlags (blocked for dependencies). Convert the code to ARC.`, { line: lineOf('requires_arc') });
          else if (Array.isArray(a.requires_arc)) d('warning', `${g.name}: only some files use ARC. SPM builds every file with ARC; check the non-ARC files.`, { line: lineOf('requires_arc') });
          scanFrameworkImports(g.name, g.files, ns, !!t.publicHeadersPath && t.publicHeadersPath !== '.' && pkg.extraFiles.some(e => e.owner === g.name));
        }
        // settings from xcconfig and compiler_flags
        applyBuildSettings(t, g.lang, a, unit);
        // linker
        for (const fw of a.frameworks ?? []) t.linkerSettings.push(`.linkedFramework(${q(fw)})`);
        for (const fw of a.weak_frameworks ?? []) t.linkerSettings.push(`.linkedFramework(${q(fw)})`);
        for (const lib of a.libraries ?? []) t.linkerSettings.push(`.linkedLibrary(${q(lib.replace(/^lib/, ''))})`);
        for (const pf of unit.platformFrameworks) t.linkerSettings.push(`.linkedFramework(${q(pf.framework)}, .when(platforms: [.${SPM_PLATFORM[pf.platform]}]))`);
        t.linkerSettings = [...new Set(t.linkerSettings)];
        if (a.weak_frameworks?.length) d('info', `${g.name}: weak_frameworks are linked normally in SPM.`);

        if (unit.variant) linkVariant(t, g.files, myRes);
        if (g.lang === 'swift') swiftTargets.add(t);
        scanBundleUsage(g.name, g.files, myRes.length > 0, bundleNames);
        out.push(t);
      }

      // wire mixed targets: swift depends on objc
      if (mixed) {
        const sw = out.find(t => t.name === unit.name)!;
        sw.dependencies.push({ kind: 'target', name: `${unit.name}ObjC` });
        if (opts.generateExportsFile && !unit.isTest) reexport(sw.name, `${unit.name}ObjC`);
      }

      // external dependencies
      for (const t of out) for (const b of binaries) t.dependencies.push({ kind: 'target', name: b.name });
      addExternalDeps(unit, out);

      for (const t of out) if (!pkg.targets.some(x => x.name === t.name)) pkg.targets.push(t);
      return out;
    }

    function addExternalDeps(unit: Unit, targets: TargetModel[]) {
      const line = unit.line ?? lineOf('dependency');
      for (const { name: depName, reqs, platforms } of unit.deps) {
        const [base, ...rest] = depName.split('/');
        if (base === spec.name) continue; // internal edge
        if (parts.has(base)) { siblingLinks.push({ unit, ref: depName, platforms, warn: m => d('warning', m, { line }) }); continue; }
        const ws = workspace.find(w => w.name.toLowerCase() === base.toLowerCase());
        const wantsMain = !!ws && rest.length > 0 && importsModule(unit, sanitize(ws.mainProduct));
        for (const r of [resolveDependency(depName, reqs, workspace, dir, opts.dependencyMap), ...(wantsMain ? [resolveDependency(base, reqs, workspace, dir, opts.dependencyMap)] : [])]) {
          if (!r) {
            d('error', `${unit.name}: dependency "${depName}" has no known Swift package. Add it to the "podspecToSpm.dependencyMap" setting (git URL + product), then convert again.`, {
              line,
              fix: `"podspecToSpm.dependencyMap": { "${depName}": { "url": "https://your-git/${base}.git", "product": "${base}" } }`,
            });
            continue;
          }
          for (const m of r.messages) d(m.severity, `${unit.name}: ${m.message}`, { line });
          const existing = pkg.dependencies.find(p => p.id === r.dep.id);
          if (!existing) pkg.dependencies.push(r.dep);
          else if (existing.requirement !== r.dep.requirement) d('info', `Dependency ${r.dep.id}: kept requirement ${existing.requirement} (also asked: ${r.dep.requirement}).`);
          for (const t of targets) {
            if (!t.dependencies.some(x => x.kind === 'product' && x.name === r.product)) t.dependencies.push({ kind: 'product', name: r.product, package: r.packageName, platforms });
            // code written for CocoaPods says `import Pod`, but the subspec is its own module now
            if (wantsMain && r.source === 'workspace' && r.product !== ws!.mainProduct) reexport(t.name, r.product, true);
          }
        }
      }
    }

    function importsModule(u: Unit, m: string) {
      const re = new RegExp(`(^|\\n)\\s*(?:@\\w+\\s+)*(?:import\\s+(?:(?:struct|class|enum|protocol|func|var|let|typealias)\\s+)?${escapeRe(m)}\\b|@import\\s+${escapeRe(m)}\\b)`);
      return u.files.some(f => re.test(readSmall(path.join(dir, f)) ?? ''));
    }

    function applyBuildSettings(t: TargetModel, lang: 'swift' | 'c', a: SpecAttrs, unit: Unit) {
      const xc = { ...(a.xcconfig ?? {}), ...(a.pod_target_xcconfig ?? {}) };
      const defs = (v: string) => v.split(/\s+/).filter(x => x && x !== '$(inherited)' && !x.startsWith('$('));
      for (const [k, v] of Object.entries(xc)) {
        const val = String(v);
        if (IGNORED_XCCONFIG.has(k)) continue;
        if (k === 'GCC_PREPROCESSOR_DEFINITIONS') {
          for (const x of defs(val)) { const [n, ...rest] = x.split('='); (lang === 'c' ? t.cSettings : t.swiftSettings); if (lang === 'c') t.cSettings.push(rest.length ? `.define(${q(n)}, to: ${q(rest.join('='))})` : `.define(${q(n)})`); }
          continue;
        }
        if (k === 'SWIFT_ACTIVE_COMPILATION_CONDITIONS') {
          if (lang === 'swift') for (const x of defs(val)) t.swiftSettings.push(`.define(${q(x)})`);
          continue;
        }
        if (k === 'OTHER_SWIFT_FLAGS' || k === 'OTHER_CFLAGS' || k === 'OTHER_CPLUSPLUSFLAGS') {
          const flags = defs(val);
          const left: string[] = [];
          for (let i = 0; i < flags.length; i++) {
            const f = flags[i];
            if (f === '-D' && flags[i + 1]) { pushDefine(t, lang, k, flags[++i]); continue; }
            if (f.startsWith('-D')) { pushDefine(t, lang, k, f.slice(2)); continue; }
            left.push(f);
          }
          if (left.length) d('warning', `${t.name}: ${k} flags "${left.join(' ')}" need unsafeFlags in SPM (not allowed for dependencies). Review them.`, { line: lineOf('pod_target_xcconfig') ?? lineOf('xcconfig') });
          continue;
        }
        if (k === 'USER_HEADER_SEARCH_PATHS' || k === 'HEADER_SEARCH_PATHS') {
          const left: string[] = [];
          for (const raw of val.match(/"[^"]*"|\S+/g) ?? []) {
            const item = raw.replace(/^"|"$/g, '').replace(/^\$\((\w+)\)/, '${$1}');
            if (!item || item === '${inherited}') continue;
            // paths below the pod's own folder can be kept; anything else lies outside the package
            const own = /^\$\{PODS_TARGET_SRCROOT\}(?:\/(.*))?$/.exec(item) ?? new RegExp(`^\\$\\{PODS_ROOT\\}/${escapeRe(spec.name)}(?:/(.*))?$`).exec(item);
            const sub = own && path.posix.normalize(own[1] || '.').replace(/\/$/, '');
            if (!own || /[*$]/.test(sub!) || sub!.startsWith('..')) { left.push(raw); continue; }
            if (lang !== 'c') continue;
            const flag = `.headerSearchPath(${q(path.posix.relative(t.path === '.' ? '' : t.path, sub === '.' ? '' : sub!) || '.')})`;
            if (!t.cSettings.includes(flag)) t.cSettings.push(flag);
          }
          if (left.length) d('warning', `${t.name}: ${k} "${left.join(' ')}" — add .headerSearchPath(...) entries by hand if needed (paths must be inside the package).`, { line: lineOf('pod_target_xcconfig') ?? lineOf('xcconfig') });
          continue;
        }
        d('info', `${t.name}: build setting ${k} = "${val}" was not converted.`, { line: lineOf('pod_target_xcconfig') ?? lineOf('xcconfig') });
      }
      for (const f of a.compiler_flags ?? []) {
        for (const part of f.split(/\s+/).filter(Boolean)) {
          if (part.startsWith('-D')) pushDefine(t, lang, 'compiler_flags', part.slice(2));
          else d('warning', `${t.name}: compiler flag "${part}" needs unsafeFlags in SPM. Review it.`, { line: lineOf('compiler_flags') });
        }
      }
      if (a.user_target_xcconfig && Object.keys(a.user_target_xcconfig).length) d('warning', `${t.name}: user_target_xcconfig changes the *app's* build settings. SPM can't do that; document it for app teams.`, { line: lineOf('user_target_xcconfig') });
      void unit;
    }

    function pushDefine(t: TargetModel, lang: 'swift' | 'c', key: string, def: string) {
      const [n, ...rest] = def.split('=');
      if (lang === 'swift' || key === 'OTHER_SWIFT_FLAGS') { if (lang === 'swift') t.swiftSettings.push(`.define(${q(n)})`); return; }
      t.cSettings.push(rest.length ? `.define(${q(n)}, to: ${q(rest.join('='))})` : `.define(${q(n)})`);
    }

    function scanBundleUsage(target: string, files: string[], hasResources: boolean, bundleNames: string[]) {
      if (!hasResources) return;
      const re = /Bundle\s*\(\s*for\s*:|\bbundleForClass\s*:|URLForResource:\s*@"[^"]*"\s+withExtension:\s*@"bundle"|forResource\s*:\s*"[^"]*"\s*,\s*(?:withExtension|ofType)\s*:\s*"bundle"/;
      const hits: { file: string; line: number }[] = [];
      for (const f of files) {
        if (!(SWIFT_EXT.has(ext(f)) || C_SRC_EXT.has(ext(f)))) continue;
        const text = readSmall(path.join(dir, f));
        if (!text) continue;
        text.split('\n').forEach((l, i) => { if (re.test(l) && !/SWIFTPM_MODULE_BUNDLE|Bundle\.module/.test(l)) hits.push({ file: f, line: i + 1 }); });
      }
      for (const h of hits.slice(0, 50)) {
        pkg.diagnostics.push({
          severity: 'warning', file: path.join(dir, h.file), line: h.line,
          message: `${target}: resource lookup won't find SPM resources. Use Bundle.module (Swift) or SWIFTPM_MODULE_BUNDLE (ObjC) under SWIFT_PACKAGE.`,
          fix: `#if SWIFT_PACKAGE\nlet bundle = Bundle.module\n#else\nlet bundle = Bundle(for: SomeClass.self) // existing CocoaPods lookup${bundleNames.length ? ` (bundle "${bundleNames[0]}")` : ''}\n#endif`,
        });
      }
    }

    /** move a target to SPMSupport/Variants/<name>, a mirror of its folder made of links to the real files */
    function linkVariant(t: TargetModel, files: string[], res: string[]) {
      const real = t.path === '.' ? '' : t.path;
      const base = `SPMSupport/Variants/${t.name}`;
      const keep = new Set([...files, ...res.flatMap(r => (tree.dirs.has(r) ? tree.filesUnder(r) : [r]))]);
      for (const e of pkg.extraFiles) if (e.owner === t.name) { e.path = `${base}/${rel(real, e.path)}`; e.excludeRoot = 'SPMSupport'; }
      // a folder is linked whole only if everything in it belongs to this target
      for (const c of tree.cover(real, keep, () => true, false)) {
        const p = real ? `${real}/${c}` : c;
        const inside = tree.dirs.has(p) && (pkg.extraFiles.some(e => e.owner === t.name && e.path.startsWith(`${base}/${c}/`)) || res.some(r => r !== p && isUnder(r, p)));
        const items = inside ? tree.filesUnder(p) : [p];
        for (const i of items) pkg.extraFiles.push({ path: `${base}/${rel(real, i)}`, symlinkTo: i, owner: t.name, excludeRoot: 'SPMSupport' });
      }
      t.path = base;
      t.exclude = [];
      t.sources = undefined;
      const covered = (p: string) => [...keep].some(f => HEADER_EXT.has(ext(f)) && dirname(f) === p);
      t.cSettings = t.cSettings.map(s => {
        const m = /^\.headerSearchPath\((".*")\)$/.exec(s);
        if (!m) return s;
        const p = path.posix.normalize(path.posix.join(real, JSON.parse(m[1]) as string));
        const at = p === '.' ? '' : p;
        return `.headerSearchPath(${q(isUnder(at, real) && covered(at) ? rel(real, at) || '.' : path.posix.relative(base, at) || '.')})`;
      });
    }

    function quotedElsewhere(self: Unit, header: string): boolean {
      const re = new RegExp(`#\\s*(import|include)\\s*"(?:[^"]*/)?${escapeRe(header)}"`);
      return units.some(u => u !== self && !u.isTest && [...u.publicHeaders].some(h => re.test(readSmall(path.join(dir, h)) ?? '')));
    }

    function usesFrameworkImports(files: string[], ns: string): boolean {
      const re = new RegExp(`#\\s*(import|include)\\s*<${escapeRe(ns)}/[^>]+>`);
      return files.some(f => { const tx = readSmall(path.join(dir, f)); return !!tx && re.test(tx); });
    }

    function scanFrameworkImports(target: string, files: string[], ns: string, includeLayout: boolean) {
      const own = new RegExp(`#\\s*(import|include)\\s*<${escapeRe(ns)}/[^>]+>`);
      for (const f of files) {
        const text = readSmall(path.join(dir, f));
        if (!text) continue;
        const lines = text.split('\n');
        const swiftIdx = lines.findIndex(l => /#\s*(import|include)\s*[<"][^>"]*-Swift\.h[">]/.test(l));
        if (swiftIdx >= 0) pkg.diagnostics.push({
          severity: 'error', file: path.join(dir, f), line: swiftIdx + 1,
          message: `${target}: ObjC code imports the generated "-Swift.h" header, which doesn't exist inside an SPM target.`,
          fix: 'Move the code that needs Swift into the Swift target, or call it through an ObjC protocol / block that Swift sets up.',
        });
        if (!includeLayout) {
          const idx = lines.findIndex(l => own.test(l));
          if (idx >= 0) pkg.diagnostics.push({
            severity: 'warning', file: path.join(dir, f), line: idx + 1,
            message: `${target}: imports like <${ns}/…> need an include/${ns}/ folder in SPM.`,
          });
        }
      }
    }

  }

  // pods in the same folder that depend on each other (also Pod/Subspec)
  for (const { unit, ref, platforms, warn } of siblingLinks) {
    const [base, ...rest] = ref.split('/');
    const p = parts.get(base)!;
    const units = podUnits.get(base) ?? [];
    const subs = new Set(rest.length ? p.closure(rest.join('/')) : ['']);
    const main = units.find(u => u.isMain);
    const found = rest.length ? units.filter(u => !u.isTest && u.nodes.some(n => subs.has(n.path))) : main ? [main] : [];
    if (!found.some(u => unitTargets.get(u)?.length)) { warn(`${unit.name}: "${ref}" has no target to depend on.`); continue; }
    for (const u of found) link(unit, u, platforms);
    if (main && rest.length && !found.includes(main) && unit.files.some(f => new RegExp(`\\bimport\\s+${escapeRe(p.moduleName)}\\b`).test(readSmall(path.join(dir, f)) ?? ''))) link(unit, main, platforms, false);
  }

  function reexport(target: string, module: string, guard = false) {
    if (!exportsOf.has(target)) exportsOf.set(target, new Map());
    exportsOf.get(target)!.set(module, guard);
  }

  /** every target of `u` depends on every target of `on` */
  function link(u: Unit, on: Unit, platforms?: PlatformName[], exported = true) {
    const theirs = unitTargets.get(on) ?? [];
    for (const t of unitTargets.get(u) ?? []) {
      if (t.kind === 'binary') continue;
      for (const x of theirs) {
        if (x.name !== t.name && !t.dependencies.some(y => y.kind === 'target' && y.name === x.name)) t.dependencies.push({ kind: 'target', name: x.name, platforms });
        if (exported && u !== on) reexport(t.name, x.name, x.kind === 'binary' || !!platforms?.length);
      }
      // ObjC code imports headers of other subspecs by plain name: #import "Header.h"
      if (u.files.some(f => C_SRC_EXT.has(ext(f)) || HEADER_EXT.has(ext(f))) && !isSwiftTarget(t)) {
        const seen = new Set<Unit>();
        const add = (x: Unit) => {
          if (seen.has(x)) return;
          seen.add(x);
          for (const h of new Set(x.files.filter(f => HEADER_EXT.has(ext(f))).map(dirname))) {
            const s = `.headerSearchPath(${q(path.posix.relative(t.path === '.' ? '' : t.path, h) || '.')})`;
            if (!t.cSettings.includes(s)) t.cSettings.push(s);
          }
          x.edges.forEach(add);
        };
        add(on);
      }
    }
  }

  function isSwiftTarget(t: TargetModel) { return swiftTargets.has(t) || t.path.startsWith('SPMSupport/'); }

  // Swift targets re-export what they are built on, so sources need no new `import` lines
  if (opts.generateExportsFile) for (const [name, mods] of exportsOf) {
    const t = pkg.targets.find(x => x.name === name);
    if (!t || !isSwiftTarget(t)) continue;
    const lines = [...mods].map(([m, guard]) => (guard ? `#if canImport(${m})\n@_exported import ${m}\n#endif` : `@_exported import ${m}`)).join('\n');
    const stubbed = pkg.extraFiles.find(e => e.owner === name && e.path.endsWith('SPMStub.swift'));
    if (stubbed) { stubbed.content += `#if SWIFT_PACKAGE\n${lines}\n#endif\n`; continue; }
    const file = path.posix.join(t.path === '.' ? '' : t.path, `${name}SPMExports.swift`);
    pkg.extraFiles.push({ path: file, owner: name, excludeRoot: file.startsWith('SPMSupport/') ? 'SPMSupport' : file, content: `// Generated by Podspec to SPM.\n// CocoaPods compiles all subspecs into one module; here they are separate modules.\n#if SWIFT_PACKAGE\n${lines}\n#endif\n` });
    if (t.sources) t.sources.push(path.posix.basename(file));
  }

  // keep generated files (header links, SPMExports.swift) out of targets that don't own them
  for (const t of pkg.targets) {
    if (t.kind === 'binary') continue;
    const base = t.path === '.' ? '' : t.path;
    for (const x of new Set(pkg.extraFiles.filter(e => e.owner !== t.name).map(e => e.excludeRoot))) {
      if (x !== base && isUnder(x, base) && !t.exclude.some(e => isUnder(rel(base, x), e))) t.exclude.push(rel(base, x));
    }
  }
  if (!pkg.targets.length) pkg.diagnostics.push({ severity: 'error', message: 'No targets could be made, so no Package.swift was generated.', file: pkg.podspecFiles[0] });

  pkg.platforms = (Object.entries(platformMap) as [PlatformName, string][]).filter(([p]) => PLATFORMS.includes(p)).map(([p, v]) => `.${SPM_PLATFORM[p]}(${q(normVersion(v, 2))})`);
  return pkg;
}

// ---------------------------------------------------------------------------

function mergeAttrs(into: SpecAttrs, from: SpecAttrs) {
  const lists = ['source_files', 'exclude_files', 'public_header_files', 'private_header_files', 'resources', 'frameworks', 'weak_frameworks',
    'libraries', 'vendored_frameworks', 'vendored_libraries', 'compiler_flags', 'preserve_paths'] as const;
  for (const k of lists) if (from[k]?.length) into[k] = [...new Set([...(into[k] ?? []), ...from[k]!])];
  for (const k of ['resource_bundles', 'pod_target_xcconfig', 'user_target_xcconfig', 'xcconfig'] as const) {
    if (!from[k]) continue;
    const cur = (into[k] ??= {}) as Record<string, unknown>;
    for (const [kk, v] of Object.entries(from[k]!)) {
      if (k === 'resource_bundles') cur[kk] = [...new Set([...((cur[kk] as string[]) ?? []), ...(v as string[])])];
      else cur[kk] = cur[kk] && cur[kk] !== v ? `${cur[kk]} ${v}` : v;
    }
  }
  if (from.dependencies) into.dependencies = { ...(into.dependencies ?? {}), ...from.dependencies };
  if (from.requires_arc !== undefined) into.requires_arc = into.requires_arc !== undefined && String(into.requires_arc) !== String(from.requires_arc) ? [] : from.requires_arc;
  if (from.header_dir) into.header_dir = from.header_dir;
}

// ---------------------------------------------------------------------------

export function resolveDependency(depName: string, reqs: string[], workspace: WorkspacePod[], pkgDir: string, userMap: Record<string, DepMapEntry>):
  { dep: PackageDepModel; product: string; packageName: string; source: string; messages: { severity: Diagnostic['severity']; message: string }[] } | undefined {
  const messages: { severity: Diagnostic['severity']; message: string }[] = [];
  const base = depName.split('/')[0];
  const findKey = (m: Record<string, DepMapEntry>, k: string) => Object.keys(m).find(x => x.toLowerCase() === k.toLowerCase());

  let entry: (DepMapEntry & { note?: string }) | undefined;
  let source = '';
  const uk = findKey(userMap, depName) ?? findKey(userMap, base);
  if (uk) { entry = userMap[uk]; source = 'settings'; }
  if (!entry) {
    const ws = workspace.find(w => w.name.toLowerCase() === base.toLowerCase());
    if (ws) {
      const sub = depName.split('/').slice(1).join('/');
      const product = (sub && ws.subProducts?.[sub]) || ws.mainProduct;
      entry = ws.git ? { url: ws.git, product, from: ws.version } : { path: path.relative(pkgDir, ws.dir) || '.', product };
      source = 'workspace';
      if (!ws.git) messages.push({ severity: 'info', message: `"${depName}" linked by local path (no git source in its podspec). Switch to a git URL before release.` });
      if (sub && !ws.subProducts?.[sub]) messages.push({ severity: 'warning', message: `"${depName}": that subspec doesn't exist in "${ws.name}"; linked to "${product}".` });
    }
  }
  if (!entry) {
    const k = lookupKnown(depName);
    if (k) { entry = k; source = 'builtin'; if (k.note) messages.push({ severity: 'warning', message: k.note }); }
  }
  if (!entry || (!entry.url && !entry.path)) return undefined;

  const product = entry.product ?? base;
  let packageName = entry.package;
  if (!packageName) packageName = entry.url ? entry.url.replace(/\.git$/, '').replace(/\/+$/, '').split(/[/:]/).pop()! : path.basename(path.resolve(pkgDir, entry.path!));

  let requirement: string;
  if (entry.path) requirement = '';
  else {
    const r = toSpmRequirement(reqs);
    if (r) requirement = r;
    else if (entry.from) { requirement = `from: ${q(normVersion(entry.from, 3))}`; if (source === 'builtin') messages.push({ severity: 'info', message: `No version given for "${depName}"; used from: "${normVersion(entry.from, 3)}".` }); }
    else { requirement = `from: "1.0.0"`; messages.push({ severity: 'warning', message: `No version for "${depName}"; used from: "1.0.0". Set the right version.` }); }
    if (reqs.length && !r) messages.push({ severity: 'warning', message: `Couldn't convert version "${reqs.join(', ')}" of "${depName}".` });
  }
  const id = (entry.url ?? `path:${entry.path}`).toLowerCase().replace(/\.git$/, '');
  return { dep: { id, url: entry.url, path: entry.path, requirement }, product, packageName, messages, source };
}

/** CocoaPods requirement → SPM requirement text (without .package(...) wrapper) */
export function toSpmRequirement(reqs: string[]): string | undefined {
  const parsed = reqs.map(r => r.trim()).filter(Boolean).map(r => {
    const m = /^(~>|>=|<=|>|<|=|!=)?\s*v?([0-9][0-9A-Za-z.\-+]*)$/.exec(r);
    return m ? { op: m[1] ?? '=', v: m[2] } : undefined;
  });
  if (!parsed.length) return undefined;
  if (parsed.some(p => !p)) return undefined;
  const ps = parsed as { op: string; v: string }[];
  if (ps.length === 1) {
    const { op, v } = ps[0];
    const parts = v.split('.');
    if (op === '~>') {
      if (parts.length <= 2) return `.upToNextMajor(from: ${q(normVersion(v, 3))})`;
      return `.upToNextMinor(from: ${q(normVersion(v, 3))})`;
    }
    if (op === '=') return `exact: ${q(normVersion(v, 3))}`;
    if (op === '>=') return `from: ${q(normVersion(v, 3))}`;
    if (op === '>') return `from: ${q(bumpPatch(normVersion(v, 3)))}`;
    if (op === '<' || op === '<=') return `"0.0.0"..<${q(op === '<' ? normVersion(v, 3) : bumpPatch(normVersion(v, 3)))}`;
    return undefined;
  }
  // several requirements: intersect them
  let lo = '0.0.0';
  let hi: string | undefined;
  const up = (v: string) => { if (cmpVer(v, lo) > 0) lo = v; };
  const down = (v: string) => { if (!hi || cmpVer(v, hi) < 0) hi = v; };
  for (const { op, v } of ps) {
    const n = normVersion(v, 3);
    if (op === '=') return `exact: ${q(n)}`;
    if (op === '>=') up(n);
    else if (op === '>') up(bumpPatch(n));
    else if (op === '<') down(n);
    else if (op === '<=') down(bumpPatch(n));
    else if (op === '~>') {
      up(n);
      const [a, b] = n.split('.').map(Number);
      down(v.split('.').length <= 2 ? `${a + 1}.0.0` : `${a}.${b + 1}.0`);
    } // != has no SPM form; the other limits still hold
  }
  if (!hi) return ps.some(p => p.op !== '!=') ? `from: ${q(lo)}` : undefined;
  return cmpVer(lo, hi) < 0 ? `${q(lo)}..<${q(hi)}` : undefined;
}

export function normVersion(v: string, n: number): string {
  const m = /^v?([0-9.]+)(.*)$/.exec(v);
  const parts = (m?.[1] ?? '0').split('.').filter(Boolean);
  while (parts.length < n) parts.push('0');
  const pre = /^[-.]?([A-Za-z][0-9A-Za-z.-]*)/.exec(m?.[2] ?? '')?.[1];
  return parts.slice(0, Math.max(n, Math.min(parts.length, 3))).join('.') + (pre && n === 3 ? `-${pre}` : '');
}

function bumpPatch(v: string) { const p = v.split('-')[0].split('.').map(Number); p[2] = (p[2] ?? 0) + 1; return p.join('.'); }

export function cmpVer(a: string, b: string): number {
  const pa = a.split('.').map(x => parseInt(x, 10) || 0);
  const pb = b.split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d; }
  return 0;
}

export const q = (s: string) => JSON.stringify(s);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readSmall(file: string): string | undefined {
  try {
    const st = fs.statSync(file);
    if (st.size > 2_000_000) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch { return undefined; }
}
