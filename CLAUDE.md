# RokuKit

Standalone local Windows development, simulation, certification-audit, and physical-device LAN studio for Roku BrighterScript / SceneGraph channels — published by Overbuilt Works.

## Working Rules
- Zero GPL/LGPL dependencies (MIT/BSD/Apache-2.0/ISC only: `brighterscript`, `brs-engine`, `@rokucommunity/bslint`).
- Zero personal names, paths, emails, Roku developer passwords, device serials, or LAN IPs anywhere in code, docs, tests, or release artifacts.
- Plain, crisp developer English throughout UI, CLI, and docs.
- Build and verify: Node CLI/runtime tests (`npm test` in `runtime/`), `.NET 10` solution (`dotnet build RokuKit.sln -c Release` 0 warnings, `dotnet test RokuKit.sln -c Release` 100% pass), and live WPF visual audit.
- Git author: `Overbuilt Works <support@overbuiltworks.com>`.
