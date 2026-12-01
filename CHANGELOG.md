# Changelog

## 1.1.0
Subspecs
- Files shared through `exclude_files` are no longer lost.
- Nested subspecs are kept, and inherit their parent's files, settings, frameworks and dependencies.
- Subspec targets re-export their dependencies, so sources need no new `import` lines.
- `Pod/Sub` dependencies link to the right product, in the same folder and across the workspace.
- Circular, dependency-only and header-only subspecs, `default_subspecs = :none` and name collisions are handled.
- Mixed Swift/ObjC subspecs build. ObjC headers are found across subspecs, including plain-name imports in public headers.
- Subspecs that are alternative builds of the same files (country, brand) become separate complete targets. Before, one variant's code was compiled into the others.
- Split mode reports `Pod.Type` qualifiers that can't compile.

Other fixes
- Resources beside listed source folders no longer fail with "duplicate rule". Same-named resources and git tags SPM can't read are reported.
- ObjC test specs no longer produce an invalid manifest.
- `HEADER_SEARCH_PATHS` under `${PODS_TARGET_SRCROOT}` and `${PODS_ROOT}/<Pod>` are converted.
- Platform-only dependencies keep their platform; array xcconfig values keep every flag.
- Several version requirements on one dependency are intersected.
- Declining to overwrite Package.swift writes nothing else either.
- "Build Package with Xcode" works next to an .xcodeproj and picks a scheme that builds every product.
- `reviewBeforeWriting` is respected. `pod` is found when VS Code starts from the Dock.

Generated files are now named `<Target>SPMExports.swift`, `<Target>SPMStub.*` and `SPMSupport/`. Commit them with Package.swift, and delete any old `SPMExports.swift`.

## 1.0.0
- First release: offline podspec → Package.swift conversion, validation, Xcode build command.
