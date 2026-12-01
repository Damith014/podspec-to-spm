import * as fs from 'fs';
import { execFileSync } from 'child_process';
import * as path from 'path';
import { Diagnostic, PLATFORMS, PlatformName, PodSpec, SpecAttrs } from './model';
import { parsePodspecRuby } from './podspecParser';

export interface LoadResult { spec?: PodSpec; diagnostics: Diagnostic[]; via: 'json' | 'cocoapods' | 'builtin' }

/**
 * Load a .podspec or .podspec.json.
 * useCocoaPods: 'auto' tries `pod ipc spec` (works offline, needs CocoaPods installed) then falls back
 * to the built-in parser. 'never' always uses the built-in parser.
 */
export function loadPodspec(file: string, useCocoaPods: 'auto' | 'always' | 'never' = 'auto', podPath = 'pod'): LoadResult {
  if (file.endsWith('.json')) {
    try {
      return { spec: normalizeJsonSpec(JSON.parse(fs.readFileSync(file, 'utf8'))), diagnostics: [], via: 'json' };
    } catch (e) {
      return { diagnostics: [{ severity: 'error', message: `Invalid podspec JSON: ${(e as Error).message}`, file }], via: 'json' };
    }
  }
  if (useCocoaPods !== 'never') {
    try {
      const out = execFileSync(podPath, ['ipc', 'spec', path.basename(file)], {
        cwd: path.dirname(file), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, COCOAPODS_DISABLE_STATS: 'true', LANG: process.env.LANG || 'en_US.UTF-8', PATH: [process.env.PATH ?? '', ...EXTRA_PATH].join(path.delimiter) },
      });
      const json = out.slice(out.indexOf('{'));
      const spec = normalizeJsonSpec(JSON.parse(json));
      // keep line numbers from the built-in parser for nicer diagnostics
      const local = safeBuiltin(file);
      copyLines(local, spec);
      return { spec, diagnostics: [], via: 'cocoapods' };
    } catch (e) {
      if (useCocoaPods === 'always') {
        return { diagnostics: [{ severity: 'error', message: `\`pod ipc spec\` failed: ${(e as Error).message.split('\n')[0]}`, file }], via: 'cocoapods' };
      }
    }
  }
  const r = parsePodspecRuby(fs.readFileSync(file, 'utf8'), file);
  return { spec: r.spec, diagnostics: r.diagnostics, via: 'builtin' };
}

function copyLines(from: PodSpec | undefined, to: PodSpec) {
  if (!from) return;
  if (from.lines) to.lines = from.lines;
  for (const k of ['subspecs', 'testspecs'] as const) for (const s of to[k] ?? []) copyLines(from[k]?.find(x => x.name === s.name), s);
}

// VS Code started from the Dock doesn't get the shell's PATH, so `pod` would never be found
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', `${process.env.HOME ?? ''}/.rbenv/shims`, `${process.env.HOME ?? ''}/.asdf/shims`];

function safeBuiltin(file: string): PodSpec | undefined {
  try { return parsePodspecRuby(fs.readFileSync(file, 'utf8'), file).spec; } catch { return undefined; }
}

const LIST_KEYS = ['source_files', 'exclude_files', 'public_header_files', 'private_header_files', 'resources', 'frameworks',
  'weak_frameworks', 'project_header_files', 'libraries', 'vendored_frameworks', 'vendored_libraries', 'compiler_flags', 'preserve_paths'];

function arr(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map(String);
  return [String(v)];
}

function normAttrs(j: Record<string, unknown>, into: SpecAttrs) {
  for (const k of LIST_KEYS) { const a = arr(j[k]); if (a) (into as Record<string, unknown>)[k] = a; }
  if (j.resource_bundles && typeof j.resource_bundles === 'object') {
    into.resource_bundles = {};
    for (const [k, v] of Object.entries(j.resource_bundles as object)) into.resource_bundles[k] = arr(v) ?? [];
  }
  if (j.dependencies && typeof j.dependencies === 'object') {
    into.dependencies = {};
    for (const [k, v] of Object.entries(j.dependencies as object)) into.dependencies[k] = arr(v) ?? [];
  }
  for (const k of ['pod_target_xcconfig', 'user_target_xcconfig', 'xcconfig'] as const) {
    if (j[k] && typeof j[k] === 'object') into[k] = Object.fromEntries(Object.entries(j[k] as object).map(([n, v]) => [n, Array.isArray(v) ? v.join(' ') : String(v)]));
  }
  if (j.requires_arc !== undefined) into.requires_arc = typeof j.requires_arc === 'boolean' ? j.requires_arc : arr(j.requires_arc);
  if (j.module_map !== undefined) into.module_map = j.module_map as string | boolean;
  if (typeof j.header_dir === 'string') into.header_dir = j.header_dir;
}

export function normalizeJsonSpec(j: Record<string, unknown>): PodSpec {
  const spec: PodSpec = { name: String(j.name ?? '') };
  if (j.version !== undefined) spec.version = String(j.version);
  if (typeof j.module_name === 'string') spec.module_name = j.module_name;
  const src = j.source as Record<string, unknown> | undefined;
  if (src && typeof src.git === 'string') spec.source_git = src.git;
  if (src && typeof src.tag === 'string') spec.source_tag = src.tag;
  if (j.platforms && typeof j.platforms === 'object') {
    spec.platforms = {};
    for (const [k, v] of Object.entries(j.platforms as object)) {
      const p = (k === 'macos' ? 'osx' : k) as PlatformName;
      if ((PLATFORMS as string[]).includes(p)) spec.platforms[p] = v == null ? null : String(v);
    }
  }
  const sv = j.swift_versions ?? j.swift_version;
  if (sv !== undefined) spec.swift_versions = arr(sv);
  if (j.static_framework !== undefined) spec.static_framework = !!j.static_framework;
  const ds = j.default_subspecs ?? j.default_subspec;
  if (ds !== undefined) spec.default_subspecs = arr(ds);
  if (typeof j.prepare_command === 'string') spec.prepare_command = j.prepare_command;
  if (j.script_phases) spec.script_phases = arr(j.script_phases as unknown) as unknown[];
  normAttrs(j, spec);
  for (const p of PLATFORMS) {
    const key = p === 'osx' && j.macos ? 'macos' : p;
    const pj = j[key];
    if (pj && typeof pj === 'object') {
      const a: SpecAttrs = {};
      normAttrs(pj as Record<string, unknown>, a);
      if (Object.keys(a).length) (spec.platformAttrs ??= {})[p] = a;
    }
  }
  if (Array.isArray(j.subspecs)) spec.subspecs = j.subspecs.map(s => normalizeJsonSpec(s));
  if (Array.isArray(j.testspecs)) spec.testspecs = j.testspecs.map(s => normalizeJsonSpec(s));
  if (Array.isArray(j.appspecs)) spec.appspecs = j.appspecs.map(s => normalizeJsonSpec(s));
  return spec;
}
