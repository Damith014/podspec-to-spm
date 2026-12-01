// Decides which SPM target every subspec belongs to. Pure: no file access, so the
// result can also answer "which product is Pod/Sub?" for pods elsewhere in the workspace.

import { ConvertOptions, PodSpec } from './model';

export interface Node { path: string; spec: PodSpec; parent?: Node; children: Node[] }

export interface UnitDef {
  name: string;
  /** subspecs whose files live in this target ('' is the root spec) */
  nodes: Node[];
  isMain: boolean;
  isTest: boolean;
  /** split mode: `Pod` target without sources that re-exports the default subspecs */
  umbrella: boolean;
  /** tests only: subspec path the tests belong to */
  testOf?: string;
  line?: number;
}

export interface Partition {
  moduleName: string;
  units: UnitDef[];
  /** a subspec plus the nested subspecs it brings in by default */
  closure(path: string): string[];
  unitOf(path: string): UnitDef | undefined;
}

export function sanitize(name: string): string {
  const s = name.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[0-9]/.test(s) ? '_' + s : s;
}
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const moduleNameOf = (spec: PodSpec) => sanitize(spec.module_name ?? spec.name);

/** module names that subspec targets in the same folder must not take */
export function reservedNames(specs: PodSpec[]): Set<string> {
  return new Set(specs.flatMap(s => [moduleNameOf(s), `${moduleNameOf(s)}ObjC`]));
}

export function partition(spec: PodSpec, opts: ConvertOptions, reserved: Set<string>): Partition {
  const moduleName = moduleNameOf(spec);
  const root: Node = { path: '', spec, children: [] };
  const flat: Node[] = [];
  const walk = (parent: Node) => {
    for (const s of parent.spec.subspecs ?? []) {
      const n: Node = { path: parent.path ? `${parent.path}/${s.name}` : s.name, spec: s, parent, children: [] };
      parent.children.push(n);
      flat.push(n);
      walk(n);
    }
  };
  walk(root);
  const byPath = new Map([root, ...flat].map(n => [n.path, n]));

  const defaults = (n: Node): string[] => {
    const d = n.spec.default_subspecs;
    if (d?.length === 1 && d[0] === 'none') return [];
    return (d?.length ? d : n.children.map(c => c.spec.name)).map(x => (n.path ? `${n.path}/${x}` : x));
  };
  const closure = (p: string): string[] => {
    const out = new Set<string>();
    const go = (x: string) => {
      const n = byPath.get(x);
      if (!n || out.has(x)) return;
      out.add(x);
      defaults(n).forEach(go);
    };
    go(p);
    return [...out];
  };

  const used = new Set(reserved);
  const unique = (name: string) => {
    let s = name;
    for (let i = 1; used.has(s) || used.has(`${s}ObjC`); i++) s = `${name}Subspec${i > 1 ? i : ''}`;
    used.add(s);
    used.add(`${s}ObjC`);
    return s;
  };
  const nameOf = (p: string) => unique(sanitize(moduleName + p.split('/').map(upperFirst).join('')));
  const unit = (u: Partial<UnitDef> & { name: string }): UnitDef => ({ nodes: [], isMain: false, isTest: false, umbrella: false, ...u });

  const units: UnitDef[] = [];
  if (opts.subspecMode === 'split' && flat.length) {
    units.push(unit({ name: unique(`${moduleName}Root`), nodes: [root] }));
    for (const n of flat) units.push(unit({ name: nameOf(n.path), nodes: [n], line: n.spec.lines?.name }));
    units.push(unit({ name: moduleName, isMain: true, umbrella: true }));
  } else {
    // default subspecs, what they inherit from, and the subspecs they depend on
    const inMain = new Set<string>();
    const visit = (p: string) => {
      const n = byPath.get(p);
      if (!n || inMain.has(p)) return;
      inMain.add(p);
      for (let a: Node | undefined = n; a; a = a.parent) {
        inMain.add(a.path);
        for (const dep of depNames(a.spec)) {
          const [base, ...rest] = dep.split('/');
          if (base === spec.name && rest.length) closure(rest.join('/')).forEach(visit);
        }
      }
    };
    closure('').forEach(visit);
    units.push(unit({ name: moduleName, isMain: true, nodes: [root, ...flat].filter(n => inMain.has(n.path)) }));
    const taken = new Set(inMain);
    for (const n of flat) {
      if (taken.has(n.path)) continue;
      const nodes = closure(n.path).map(p => byPath.get(p)!).filter(x => !taken.has(x.path) && (x === n || x.path.startsWith(n.path + '/')));
      nodes.forEach(x => taken.add(x.path));
      units.push(unit({ name: nameOf(n.path), nodes, line: n.spec.lines?.name }));
    }
  }
  const unitOf = (p: string) => units.find(u => !u.isTest && u.nodes.some(n => n.path === p));

  if (opts.includeTests) {
    for (const n of [root, ...flat]) for (const ts of n.spec.testspecs ?? []) {
      const base = sanitize(moduleName + n.path.split('/').filter(Boolean).map(upperFirst).join('') + upperFirst(ts.name));
      units.push(unit({
        name: unique(base.replace(/(Tests?)?$/, 'Tests')), isTest: true, testOf: n.path, line: ts.lines?.name,
        nodes: [{ path: `${n.path}#${ts.name}`, spec: ts, children: [] }],
      }));
    }
  }
  return { moduleName, units, closure, unitOf };
}

export function depNames(s: PodSpec): string[] {
  return [...Object.keys(s.dependencies ?? {}), ...Object.values(s.platformAttrs ?? {}).flatMap(a => Object.keys(a?.dependencies ?? {}))];
}

/** subspec path → product name */
export function subProducts(p: Partition, mainProduct: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const u of p.units) if (!u.isTest) for (const n of u.nodes) if (n.path) out[n.path] = u.isMain ? mainProduct : u.name;
  return out;
}
