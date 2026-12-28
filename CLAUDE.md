# RokuKit

Standalone local Windows development, simulation, certification-audit, and physical-device LAN studio for Roku BrighterScript / SceneGraph channels — published by Overbuilt Works.

## Working Rules
- Zero GPL/LGPL-only dependencies (permissive licenses only: `brighterscript`, `brs`, `@rokucommunity/bslint`, `fflate`, `pngjs`; MIT elected for transitive `jszip`).
- Zero personal names, paths, emails, Roku developer passwords, device serials, or LAN IPs anywhere in code, docs, tests, or release artifacts.
- Plain, direct developer English throughout UI, CLI, and docs.
- Build and verify: Node CLI/runtime tests (`npm run build && npm test` in `runtime/`), `.NET 10` solution (`dotnet build RokuKit.sln -c Release` 0 warnings, `dotnet test RokuKit.sln -c Release` 100% pass), and live CLI smoke checks.
- Git author: `Overbuilt Works <support@overbuiltworks.com>`.
