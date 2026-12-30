# Third-Party Notices

RokuKit is licensed under the MIT License (see `LICENSE`). All direct and transitive runtime, build, and test dependencies are permissive open-source packages (MIT, ISC, Apache-2.0, BSD-3-Clause, BlueOak-1.0.0, Zlib, WTFPL). There are no GPL-only or LGPL-only dependencies.

## Node Runtime Dependencies (`runtime/`)

### Direct Dependencies

| Package | Version | License | Source |
| --- | --- | --- | --- |
| `brighterscript` | 0.73.10 | MIT | https://github.com/rokucommunity/brighterscript |
| `@rokucommunity/bslint` | 0.8.50 | MIT | https://github.com/rokucommunity/bslint |
| `brs` | 0.45.0 | MIT | https://github.com/sjbarag/brs |
| `fflate` | 0.8.4 | MIT | https://github.com/101arrowz/fflate |
| `pngjs` | 7.0.0 | MIT | https://github.com/pngjs/pngjs |

### Fonts

- **Fredoka** (Medium and Bold, Latin) in `runtime/assets/fonts/`: Copyright 2016 The Fredoka Project Authors, SIL Open Font License 1.1 (`OFL-Fredoka.txt`). Drawn in simulated frames in place of Roku's system font.

### External programs, not included

- **ffmpeg**: `rokukit cast` and the picture of `Video` nodes in simulated frames use an ffmpeg the user installed, as a separate program. RokuKit neither contains nor links it.

### Build / Dev Dependencies

| Package | Version | License | Source |
| --- | --- | --- | --- |
| `typescript` | 5.9.3 | Apache-2.0 | https://github.com/microsoft/TypeScript |
| `@types/node` | 22.20.8 | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |
| `@types/pngjs` | 6.0.5 | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |

### Dual-Licensed Transitive Dependency — MIT Election

- **`jszip` (3.10.2)** (transitive via `brighterscript` -> `roku-deploy`):
  Dual-licensed under `(MIT OR GPL-3.0-or-later)` by Stuart Knightley and contributors (https://github.com/Stuk/jszip).
  **RokuKit explicitly elects the MIT License** for `jszip`. RokuKit's own channel zip packaging uses MIT-licensed `fflate`.

### Notable Non-MIT Permissive Transitive Dependencies

All remaining transitive npm dependencies are licensed under MIT or the following permissive licenses:

- **Apache-2.0**: `@xml-tools/parser`, `chevrotain`, `long`, `thenby`, `typescript`
- **BSD-3-Clause**: `ieee754`, `source-map`
- **ISC**: `anymatch`, `cliui`, `fastq`, `get-caller-file`, `glob-parent`, `inherits`, `minimatch`, `once`, `require-main-filename`, `semver`, `set-blocking`, `which-module`, `wrappy`, `y18n`, `yargs-parser`
- **BlueOak-1.0.0**: `graceful-fs`, `sax`
- **MIT OR Apache-2.0**: `atob` (used under MIT)
- **MIT AND Zlib**: `pako`
- **WTFPL / WTFPL OR ISC / WTFPL OR MIT**: `sanitize-filename` (used under ISC), `truncate-utf8-bytes`, `utf8-byte-length` (used under MIT)

## .NET Dependencies (`src/` and `tests/`)

- `src/RokuKit.Core` and `src/RokuKit.App` depend only on the .NET 10 runtime, the Windows Desktop (WPF) SDK, and Microsoft's `System.Security.Cryptography.ProtectedData` (9.0.0), all MIT.
- `tests/RokuKit.Tests` (test-only, not shipped in release binaries):
  - `Microsoft.NET.Test.Sdk` (17.13.0) — MIT
  - `xunit` (2.9.3) — Apache-2.0
  - `xunit.runner.visualstudio` (3.0.2) — Apache-2.0
  - `Newtonsoft.Json` (transitive test runner dependency) — MIT
