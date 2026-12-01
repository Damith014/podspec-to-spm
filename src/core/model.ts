// Normalized podspec shape. Mirrors the JSON from `pod ipc spec`, so both
// loaders (built-in Ruby parser and CocoaPods itself) feed the same planner.

export type PlatformName = 'ios' | 'osx' | 'tvos' | 'watchos' | 'visionos';
export const PLATFORMS: PlatformName[] = ['ios', 'osx', 'tvos', 'watchos', 'visionos'];

export interface SpecAttrs {
  source_files?: string[];
  exclude_files?: string[];
  public_header_files?: string[];
  private_header_files?: string[];
  project_header_files?: string[];
  resources?: string[];
  resource_bundles?: Record<string, string[]>;
  dependencies?: Record<string, string[]>;
  frameworks?: string[];
  weak_frameworks?: string[];
  libraries?: string[];
  vendored_frameworks?: string[];
  vendored_libraries?: string[];
  pod_target_xcconfig?: Record<string, string>;
  user_target_xcconfig?: Record<string, string>;
  xcconfig?: Record<string, string>;
  compiler_flags?: string[];
  requires_arc?: boolean | string[];
  preserve_paths?: string[];
  module_map?: string | boolean;
  header_dir?: string;
}

export interface PodSpec extends SpecAttrs {
  name: string;
  version?: string;
  module_name?: string;
  /** git URL from s.source = { :git => ... } */
  source_git?: string;
  /** git tag from s.source, when it is known */
  source_tag?: string;
  platforms?: Partial<Record<PlatformName, string | null>>;
  swift_versions?: string[];
  static_framework?: boolean;
  default_subspecs?: string[];
  prepare_command?: string;
  script_phases?: unknown[];
  subspecs?: PodSpec[];
  testspecs?: PodSpec[];
  appspecs?: PodSpec[];
  /** platform-specific attributes, e.g. s.ios.frameworks */
  platformAttrs?: Partial<Record<PlatformName, SpecAttrs>>;
  /** 1-based line of each attribute in the .podspec (built-in parser only) */
  lines?: Record<string, number>;
}

export type Severity = 'error' | 'warning' | 'info';

export interface Diagnostic {
  severity: Severity;
  message: string;
  /** absolute file path; defaults to the podspec */
  file?: string;
  line?: number;
  /** short hint on how to fix it */
  fix?: string;
}

export interface DepMapEntry {
  url?: string;
  path?: string;
  product?: string;
  package?: string;
  /** default version used when the podspec gives no requirement */
  from?: string;
}

export interface ConvertOptions {
  /** "merge": all subspecs → one target (one module, like CocoaPods). "split": one target per subspec. */
  subspecMode: 'merge' | 'split';
  dependencyMap: Record<string, DepMapEntry>;
  swiftToolsVersion: string;
  includeTests: boolean;
  /** generate SPMExports.swift so `import Pod` also exposes the ObjC part of a mixed pod */
  generateExportsFile: boolean;
}

export const DEFAULT_OPTIONS: ConvertOptions = {
  subspecMode: 'merge',
  dependencyMap: {},
  swiftToolsVersion: '5.9',
  includeTests: true,
  generateExportsFile: true,
};
