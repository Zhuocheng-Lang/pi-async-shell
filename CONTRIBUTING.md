# Contributing to pi-async-shell

pi-async-shell is a Linux, macOS and Windows Pi extension that supervises shell executions. It is deliberately narrow: seven tools that start, wait on, read, promote, write to, cancel and inspect shell handles. It does not spawn agents, run multi-model workflows, or attach a human terminal. A change that widens that scope needs an issue first.

Issues, pull requests and reviews are welcome in English or Chinese.

## Requirements

- Linux, macOS or Windows. The runtime reads procfs on Linux and `sysctl`/`ps` on macOS, and CIM process snapshots on Windows. The `pty` binding uses optional `node-pty` on all three platforms. Windows is enabled (`capabilitiesFor("win32").supported` and `capabilitiesFor("win32").jobObjects` are true and `package.json` includes `win32` in `os`), with PowerShell 7 (`pwsh`) as its default command dialect and Git Bash as an explicit opt-in via `PI_ASYNC_SHELL`; Windows PowerShell 5.x (`powershell.exe`) is not supported. Windows has `signals: false` and `procfs: false`. Containment runs in Windows Job Objects by default (`TerminateJobObject`, `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, kernel job accounting); the per-supervisor broker is C# source shipped in `src/core/platform/win32-job-source.mjs` and compiled on demand by Microsoft's inbox `csc.exe` into a per-user cache, so it adds no npm dependency, no install script and no binary download. When a job cannot be created or `PI_ASYNC_SHELL_DISABLE_JOB_OBJECT=1` is set, containment falls back to CIM ppid closure plus `taskkill /T /F` with `WINDOWS_CONTAINMENT_NOTE`. POSIX mode bits remain distinct from NTFS ACLs.
- Node.js 22.24.0 or later. `.node-version` and `.nvmrc` pin that floor, and CI runs it alongside the current release. The test suite runs `.ts` files directly through Node's built-in type stripping.
- The pnpm version pinned by `packageManager` in `package.json`. pnpm switches to that version for you when the running pnpm differs, so any global pnpm version works. Renovate keeps the pin current.

Nothing else. The type checker, the property-test library, the Quint checker and the Pi host packages are installed by `pnpm install`, so no global `tsc`, no global `quint` and no Pi installation are needed to run the suite.

## Set up

```sh
git clone https://github.com/Zhuocheng-Lang/pi-async-shell.git
cd pi-async-shell
pnpm install
pnpm verify
```

`pnpm install` is the whole setup. It installs `typescript`, `@types/node`, `fast-check`, `@informalsystems/quint` and the Pi host packages at the versions resolved in `pnpm-lock.yaml`. `devDependencies` carry caret ranges rather than exact versions; the lockfile records the resolved version, so a toolchain bump is a manifest edit, an install and a lockfile change in one commit. A package earns a `devDependencies` entry only when this repository runs it. The Pi host packages (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`) and `typebox` are declared once, in `peerDependencies` with the Pi package convention `*` range; pnpm's `autoInstallPeers` installs the resolved copies for the type checker, the tests and the benchmark, so no `devDependencies` entry repeats them. `vale` and `lychee` are the counter-example and stay out: they are documentation gates that many other repositories use at other versions, and a contributor who has them on `PATH` does not need this package to install them.

The host packages are declared in `peerDependencies` with a `*` range, which is the Pi package convention: Pi maps those imports to its own copies at runtime and never installs them from a manifest. pnpm's `autoInstallPeers` resolves that range for the type checker, the tests and the benchmark and records the resolved version in `pnpm-lock.yaml`. Bumping them is a deliberate act: update the resolved version, run `pnpm install`, run `pnpm verify`, and commit the lockfile change with the bump.

Renovate updates dependencies from `.github/renovate.json`, run by `.github/workflows/renovate.yml` on a daily schedule, when the Renovate config changes on `main`, and on manual dispatch. Updates to the `packageManager` pnpm pin edit `package.json` and `pnpm-lock.yaml` in one commit and merge automatically once GitHub's required CI checks pass. Development dependencies, `node-pty` and GitHub Actions versions arrive as pull requests for review. Renovate never edits `peerDependencies` ranges, the Node floors in `engines.node`, `devEngines.runtime` and `actions/setup-node` matrices, `@types/node` major versions, or the benchmark competitor pins in `bench/vendors`; those stay deliberate decisions. The workflow authenticates with the `RENOVATE_TOKEN` repository secret rather than `GITHUB_TOKEN`, because pull requests opened with `GITHUB_TOKEN` do not trigger `pull_request` CI runs. The token needs write access to contents and pull requests and permission to push `.github/workflows/` changes: `repo` and `workflow` scopes on an OAuth token (obtain or refresh it with `gh auth refresh -s workflow` before piping `gh auth token` into `gh secret set RENOVATE_TOKEN`) or Contents, Pull requests and Workflows write on a fine-grained token. GitHub Actions updates and Renovate's own `renovate-version` pin in `renovate.yml` edit workflow files; without that permission GitHub rejects the branch push. Renovate itself exits 0 on that rejection, so the workflow also writes a JSONL log and fails the job if `Workflows update rejection` appears in it.

`scripts/link-host.ts` is not part of the setup. It is only needed for the benchmark, where it mirrors Pi's flat module store into `./node_modules` so a third-party extension can be loaded outside Pi. It never replaces a package pnpm manages.

`pnpm-workspace.yaml` holds the pnpm settings. `engineStrict` turns `engines.node` into a hard install requirement, so an older Node fails at install rather than inside the supervisor. `verifyDepsBeforeRun` is off because the benchmark's symlinks would otherwise look like a stale install and get pruned. `allowBuilds` permits the `node-pty` install script to use its bundled prebuild or build locally, and denies unrelated transitive install scripts. This keeps `pnpm install` non-interactive under pnpm's default `strictDepBuilds` without permitting install-time binary downloads.

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Installs the dev toolchain from `pnpm-lock.yaml`. |
| `pnpm verify` | `pnpm typecheck`, the layer dependency gate, the full test suite, then the document contract check. Run this before every pull request. |
| `pnpm typecheck` | `tsc --noEmit` over `src/` (including the shipped `.mjs` supervisor), `tests/`, `bench/` and `scripts/`. |
| `pnpm test` | The full suite, one test file at a time. |
| `pnpm test:unit` | The fast unit-test selection, including the Pi-free Application and layer-gate tests. |
| `pnpm check:layers` | Fails when Kernel or Application imports a Pi host API or the Adapter, or when Kernel imports Application. Part of `pnpm verify`. |
| `pnpm check:license` | Fails when a tracked file lacks an inline SPDX header or a `REUSE.toml` annotation, when a referenced license text is missing from `LICENSES/`, or when `LICENSES/MPL-2.0.txt` differs from `LICENSE`. Part of `pnpm verify`. |
| `pnpm dsm` | The import matrix over `src/`: partitioned DSM, propagation cost, feedback edges, per-module fan-in and fan-out. A report, not a gate. `--format markdown` or `--format json` for a document or a tool, `--root <dir>` for another directory. |
| `pnpm cochange` | The change coupling matrix over `src/`: which files changed in the same commit, how often, and whether an import edge explains it. A report, not a gate. `--scope src,tests` for the test coupling, `--threshold 1` to read a pair seen once, `--max-share 1` to keep the whole-tree commits, `--format json` for a tool. |
| `pnpm link-host` | Mirrors Pi's module store into `./node_modules` for the benchmark. |
| `pnpm bench` | Regenerates `bench/out/results.json` and `bench/REPORT.md`. |
| `pnpm surface` | Prints per-tool declaration, prose, guideline, skill and codemode catalogue sizes. `pnpm surface -- --budget 3500` changes the catalogue selection budget. |
| `pnpm surface:check` | Fails when a prompt-surface ceiling or guideline placement check is exceeded, or at the default 3,000 budget when the default catalogue omits a direct tool or the `jobs` namespace or the codemode-only catalogue omits one of the seven tools. |
| `pnpm run spec` | Type-checks the Quint model under `spec/` and simulates it: `spec:typecheck` then `spec:run`. `pnpm verify` does not call it. |
| `pnpm pack --dry-run` | Lists the files the published tarball would contain, including `LICENSE`, `LICENSES/` and `REUSE.toml`. |
| `pnpm sbom` | Writes an SPDX 2.3 JSON SBOM to `dist/pi-async-shell-<version>.spdx.json` from `package.json`, `pnpm-lock.yaml` and the installed dependency manifests. `--output <path>` and `--created <timestamp>` override the defaults; `SOURCE_DATE_EPOCH` sets the timestamp. |
| `pnpm run check:docs` | The document contract check. Node only, no binary. |
| `pnpm run docs:prose` | Vale over `docs/`. Needs `vale` on `PATH`. |
| `pnpm run docs:links` | lychee over the documentation set, offline. Needs `lychee` on `PATH`. |
| `pnpm run docs` | All three documentation gates. |

The suite starts real processes and a real Pi SDK session driven by a faux provider. It needs a supported machine with a writable temporary directory; it needs no network access. PTY tests need a working optional `node-pty` backend. Windows parser, quoting, broker-protocol and containment unit fixtures (`tests/win32.test.ts`, `tests/win32-job.test.ts`) run on other platforms, while `tests/windows-smoke.test.ts` and `tests/windows-job-live.test.ts` run owner-exit, adoption, Job Object containment, cancellation, and ConPTY cases only on Windows. A POSIX test run is not real-Windows verification; CI's `windows` job runs the full suite on `windows-latest` as a required check.

## What a change needs

Load the maintainer workflow with `/skill:async-shell-maintainer`; automatic skill discovery intentionally hides it.

- **A test that fails before the change.** The suite asserts on real process behaviour, so a fix without a test is a fix nobody can regress. `tests/helpers.ts` has `tempCwd`, `makeRegistry` and `waitFor`.
- **A changelog entry** under `[Unreleased]` in `CHANGELOG.md`, using the Keep a Changelog sections: Added, Changed, Removed, Fixed, Security.
- **Both READMEs** when a user-visible behaviour changes: `README.md` and `README.zh-CN.md`. They are maintained in parallel; a change to one is a change to the other.
- **Runtime documentation** in `docs/implementation-notes.md` when the mechanics change, an edit to the `docs/design/` series when the design changes, and an ADR in `docs/adr/` when a decision has a trade-off worth recording. The next section says which file takes what.
- **The layer boundary** stays one-way: Adapter to Application to Kernel. `src/core/` and `src/application/` must not import Pi host APIs or Adapter modules. Run `pnpm check:layers` for the mechanical check.
- **Runtime dependencies stay limited to the scoped PTY exception.** The package declares one optional native dependency, `node-pty`, loaded only for `binding: "pty"`; `pipe` keeps working without it. Pi supplies the host packages through peer dependencies. Any additional runtime dependency needs a strong argument in the pull request. Release review covers prebuild trust, Node ABI compatibility, lockfile changes, `allowBuilds`, and the rule that installation does not download a binary.
- **The tool surface stays at seven.** A new tool needs an issue that explains what the existing seven cannot express.

## Code conventions

- TypeScript ES modules with `module: NodeNext`. Relative imports keep the `.ts` extension: `rewriteRelativeImportExtensions` handles the emit side and Node's type stripping handles the runtime side.
- `strict` is on and the type checker must pass. `noEmit` is set, so `tsc` is a checker here, not a build step.
- `checkJs` is on, so the `.mjs` files under `src/` are type-checked along with the `.ts` sources. Annotate them with JSDoc rather than loosening the config.
- No code linter or formatter is configured; that is a deliberate choice, not an omission. The one lint in this repository is prose-only and covers `docs/`; the next section says why. Match the surrounding style: two spaces, double quotes, semicolons, trailing commas in multiline literals. `.editorconfig` and `.gitattributes` keep indentation and line endings consistent across editors.
- Comments explain why a decision was made. The runtime has several deliberate choices — the supervisor stdin release protocol, dialect-specific shell arguments, and supervisor-side `exit.json` records — and each one has a reason that outlives the code.
- Runtime state belongs under `.pi/async-shell/`. Never write it into the repository root.

## Documentation

`docs/` has four gates. They answer different questions, and two of them need something beyond `pnpm install`.

| Gate | Command | Needs | Question |
|---|---|---|---|
| Doc contract | `pnpm run check:docs` | Node | Do the cross-references resolve, do the two languages match, does the frontmatter name the current version, do the `Evidence:` test titles exist, is every tool name real |
| Prose lint | `pnpm run docs:prose` | `vale` on `PATH` | Does new prose use a word that `00-terminology.md` section 10 retires |
| Link check | `pnpm run docs:links` | `lychee` on `PATH` | Does every relative link and every `#anchor` resolve |
| Model | `pnpm run spec` | The `@informalsystems/quint` devDependency, and its evaluator on the first run | Does an ownership or delivery invariant survive an interleaving nobody wrote a test for |

`pnpm verify` runs the first one, because it needs nothing but Node. CI runs the three that `pnpm run docs` assembles — contract, prose and links — as a separate `docs` job.

The model stays out of both. A run of `quint run` is a random walk with no fixed trace to assert on, so its verdict is a fact about one seed rather than a gate a commit can pass, and its default backend downloads an evaluator on first use. It belongs to the change that edits the contract: run `pnpm run spec` as `spec/README.md` describes, read the trace or the clean result, and record the conclusion with the change. Run `pnpm run docs` when you touch `docs/` and you have the two binaries; run `pnpm run check:docs` otherwise, and let CI do the rest.

### Which file takes what

| The change | Where it goes |
|---|---|
| What the design is now | `docs/design/`, in both languages, in the same pull request |
| Agent workflow routing and skill ownership | `docs/design/06-skill-boundaries.md`, then the owning file under `skills/` |
| Why a rule exists, or what it replaced | `docs/adr/`, a new number. An accepted ADR keeps its body; to retire it, mark its status `Superseded by NNNN` with a link, add a header note and update the index row |
| A design that is not decided yet | `docs/rfcs/` |
| What the code does, and how it is tested | `docs/implementation-notes.md` |
| A contract worth modelling | `spec/` |

### Rules the design series follows

- **Frontmatter on every file.** `applies_to` must equal the version in `package.json`, so a version bump names the documents that owe an edit. `tracks` lists the sources the document describes.
- **A past version is marked.** A version literal that records history ends its line with `<!-- historical -->`. Any other mismatch fails the contract check, which is what keeps a stale number from surviving a release.
- **`zh-CN/` mirrors `docs/design/`** file for file, with the same heading skeleton, the same fenced blocks, the same table shape and the same code identifiers. Prose differs; code does not.
- **Cross-references are written for a checker.** Use `` `04-runtime-architecture.md` §6.2 `` rather than a bare "see above". A reference only a reader can follow is a reference that rots silently, which is what the four gates exist to prevent.

## Benchmarks

Tool exposure changes follow [RFC 0005](docs/rfcs/0005-shell-exposure-and-contracts.md).
Run `pnpm run surface:check` for the shipped interface. The
[exposure comparison](bench/README.md) measures candidates separately.
A smaller declaration does not replace the execution contract tests.

### Execution benchmark

`bench/REPORT.md` is generated. Do not edit it by hand.

```sh
pnpm link-host
pnpm install --dir bench/vendors
pnpm bench
```

`--quick`, `--only=<impls>` and `--render-only` speed up iteration; `bench/README.md` lists them. Regenerate the report when a change affects a benchmark claim, and include the regenerated report in the same pull request.

## Commits and pull requests

- One concern per pull request. Keep unrelated formatting and renames out of a fix.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): a `type(scope): subject` header, where the type is one of `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore` or `revert`, the scope is optional and lowercase, and the subject is imperative, lowercase and has no trailing period. `fix(shell_read): clamp the log cap to the header line` shows the shape.
- A breaking change carries `!` before the colon and a `BREAKING CHANGE:` footer. Release commits read `chore(release): 0.2.0`.
- Describe what changed, why, and what you ran. Paste the failing output when the change fixes a bug.
- CI runs `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` and `pnpm pack --dry-run` on Linux and macOS, on Node.js 22.24.0 and on the current release, plus the documentation gates and a compliance job. The compliance job runs `pnpm check:license`, REUSE lint (`reuse==6.3.0`), generates the SPDX SBOM and validates it with `spdx-tools==0.8.5`. The Windows job runs `pnpm install --frozen-lockfile`, `pnpm typecheck`, the full test suite with `--test-timeout=120000`, and `pnpm pack --dry-run` on `windows-latest` with Node.js 22.24.0 and 26, without `continue-on-error`. pnpm is the package manager in the pipeline: the publish job calls `pnpm publish`, and its registry probe is an HTTP request, not a second package manager; the pinned Python tools in the compliance and publish jobs are external linters like `vale` and `lychee`. A pull request that leaves CI red will not be merged. Pushing a `v*` tag checks the tag against `package.json` and renders `CHANGELOG.md` release notes before publishing to npm, then publishes the npm package, attaches the validated SPDX SBOM to the GitHub release and uploads it as a workflow artifact, and creates the GitHub release from those notes.

## Licensing of contributions

Contributions are accepted under MPL-2.0, inbound = outbound. There is no CLA and no copyright assignment: you keep the copyright in what you write, and you license it to everyone under the project license. The full license text lives in `LICENSE` and in `LICENSES/MPL-2.0.txt`; there is no `NOTICE` file because MPL-2.0 does not require one.

Every new file carries REUSE licensing information. Files that support comments start with an SPDX header, with the shebang line first when the file has one:

```ts
// SPDX-FileCopyrightText: 2026 <your name>
// SPDX-License-Identifier: MPL-2.0
```

Use a simple SPDX expression (`MPL-2.0`, not `OR`/`AND`/`WITH`) and omit `SPDX-FileContributor` unless a third-party contributor must be named. Do not write package-level tags such as `SPDX-PackageName` or `SPDX-PackageSupplier` in file headers; package metadata belongs in `REUSE.toml`.

### Files without inline headers

`REUSE.toml` declares `SPDX-FileCopyrightText` and `SPDX-License-Identifier` for the tracked files that cannot carry an inline comment or are maintained as a set: configuration and lock files, JSON/YAML/TOML, images under `docs/assets/`, documentation, skills, GitHub metadata and the benchmark reports. The annotation list is exact; add an entry when you add a file in one of those groups. `REUSE.toml` also carries the package metadata for the project.

Some trees stay out of the annotation list on purpose:

- `node_modules/`, `bench/vendors/node_modules/`, `.pi/` and `bench/out/` are ignored by `.gitignore`. The benchmark output is generated.
- `bench/vendors/` pins third-party extensions for the benchmark field. Its tracked manifests are annotated with the upstream licenses of the pinned tree, never as MPL-2.0. The installed packages keep their own `LICENSE` files under `bench/vendors/node_modules/`. Before changing a pin, read the upstream package's `LICENSE` and `package.json`, add any new license text to `LICENSES/`, and update the `bench/vendors/` annotations in the same pull request.
- Do not paste code that cannot be licensed under MPL-2.0. If a change needs a third-party snippet, say so in the pull request, add its license text to `LICENSES/`, annotate the file with its upstream copyright and SPDX identifier, and explain why it is compatible.

License identifiers referenced by any header or annotation need a matching text file in `LICENSES/<id>.txt`; `LICENSES/MPL-2.0.txt` must stay byte-identical to `LICENSE`. The downloaded license texts were obtained with `reuse download`.

### Local checks

```sh
pnpm run check:license
```

This Node-only check is part of `pnpm verify`. It validates the SPDX headers, `REUSE.toml` structure and coverage, the license text files, and the `package.json` `files` entries.

The official REUSE linter is the external gate, like `vale` and `lychee`; it is not a `devDependencies` entry. CI pins `reuse==6.3.0`. Install or run it with `uv`/`pip` and run it from the repository root:

```sh
uvx --from reuse==6.3.0 reuse lint
# or
python3 -m venv /tmp/reuse-venv && /tmp/reuse-venv/bin/pip install reuse==6.3.0 && /tmp/reuse-venv/bin/reuse lint
```

### SPDX SBOM

`pnpm run sbom` generates an SPDX 2.3 JSON document for the package and the transitive production, development, peer and optional dependency set recorded in `pnpm-lock.yaml`. It reads licenses and versions from the installed `node_modules/.pnpm` manifests, normalizes upstream license fields to SPDX identifiers, records registry checksums from the pnpm integrity values, and marks packages absent from the host install (for example platform-gated optional binaries) as `NOASSERTION`. The generator uses only `pnpm install` dependencies (`yaml`), so it runs offline; pass `--output <path>` to choose a file and `SOURCE_DATE_EPOCH` to pin `created` for reproducible output. The published package ships `LICENSE`, `LICENSES/` and `REUSE.toml` in its `files` list.

Validate a generated SBOM with the pinned SPDX tools (not a devDependency; install it with `uv`/`pip`):

```sh
pnpm run sbom -- --output dist/pi-async-shell.spdx.json
uvx --from spdx-tools==0.8.5 pyspdxtools -i dist/pi-async-shell.spdx.json
# or
python3 -m venv /tmp/spdx-venv && /tmp/spdx-venv/bin/pip install spdx-tools==0.8.5 && /tmp/spdx-venv/bin/pyspdxtools -i dist/pi-async-shell.spdx.json
```

The publish workflow runs the generator, validates the document, uploads it as a workflow artifact and attaches it to the GitHub release. The compliance job runs the same generation and validation on pull requests.

## Reporting

- Bugs and feature requests: open an issue, or a blank issue if none of the templates fit. Only a short description is required; versions, platform, tool calls and `shell_read` output are optional but help with diagnosis.
- Security problems: follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
- Conduct problems: see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
