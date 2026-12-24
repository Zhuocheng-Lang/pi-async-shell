## What changed

<!-- One or two sentences. Link the issue this closes, if there is one. -->

## Why

<!-- The behaviour that was wrong or missing. Paste the failing output when this fixes a bug. -->

## Verification

<!-- The commands you ran, and the result. -->

```sh
pnpm verify
```

## Checklist

- [ ] `pnpm verify` passes locally.
- [ ] A test covers the change, and it fails without it.
- [ ] `CHANGELOG.md` has an entry under `[Unreleased]`.
- [ ] `README.md` and `README.zh-CN.md` are updated together when user-facing behaviour changed.
- [ ] `bench/REPORT.md` was regenerated, not hand-edited, if a benchmark claim changed.
- [ ] Every new file carries REUSE licensing information: an inline SPDX header, or an entry in `REUSE.toml` when the format cannot hold a comment.
- [ ] `pnpm check:license` passes, and `reuse lint` reports no missing licensing information.
- [ ] `pnpm sbom` still generates a valid SPDX 2.3 document when package metadata or dependencies changed.
- [ ] The change is licensed under MPL-2.0 and contains no incompatible third-party code.
