# 0018. Select exposure by the host mode's measured task cost

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/design/03-execution-model-and-primitives.md` §3
- **RFC:** `docs/rfcs/0005-shell-exposure-and-contracts.md`

## Context

Seven direct declarations charge every session, but static catalogue savings do
not prove that a model can discover deferred operations at a lower whole-task
cost. Default mode and codemode-only offer different native discovery paths.
A Lean facade would also add parameter translation and a large output union,
which RFC 0005 rejects.

## Options

| Option | Evidence | Decision |
|---|---|---|
| Keep all seven direct in both modes | Reliable but charges unused declarations in default mode. | Reject for default mode; retain for codemode-only. |
| Use Native deferred operations in both modes | Default-mode cost fell, but codemode-only discovery cost and latency rose. | Reject as a universal default. |
| Select exposure by `codemode.mode` | Each mode uses the successful, lower-cost candidate in the paired trial. | **Taken.** |
| Use the PR #12 Lean facade | It adds a proxy, JSON argument bag and output union. | Reject. |

## Decision

`shell_start` remains direct with its existing schema so a plain start needs no
lookup. In default mode, `shell_await`, `shell_read`, `shell_promote`,
`shell_send`, `shell_cancel` and `shell_status` are deferred under the
`jobs` namespace. Models discover them with the host's `tool_search`.

In `codemode.mode: "only"`, all seven operations remain direct. Pi hides their
provider declarations and lists the complete independent declarations in its
native codemode section. Scripts call the unchanged `tools.shell_*()` names
through `ctx.executeTool()`. There is no registration proxy, operation-name
translation, JSON argument bag or combined output schema.

The policy registers the candidate definitions, then reads `pi.getSettings().codemode?.mode` at `session_start` and uses Pi's same-name re-registration to select the final exposure. Action methods are illegal during extension loading, so the factory never reads settings itself. The benchmark-only
`PI_ASYNC_SHELL_EXPOSURE=direct|native` override selects a candidate for
paired trials; it is not a second long-term public architecture.

Pi 1.10.0 is the minimum tested host. The required API family appeared earlier,
but no older compatibility matrix is claimed. Older hosts fail at extension
load rather than leaving six operations undiscoverable.

## Evidence

The selected matrix in ignored `bench/out/phase4-before-guidance/` used Pi
1.10.0 and `deepseek/deepseek-flash`, with eight identical tasks in each mode
and fresh sessions. All 32 runs passed their machine-checked postconditions.
The default-mode Native rows reduced aggregate total tokens from 132,266 to
120,952 (about 8.5 percent) and preserved all eight successes. The codemode-only
Native rows increased total tokens from 155,881 to 199,669 (about 28 percent),
increased elapsed time by about 46 percent and used 22 discovery calls, so that
mode keeps Direct. These are paired single-run task measurements, not universal
model rankings or absolute token thresholds.

A later namespace-guidance matrix was rejected: stronger instructions did not
produce a stable improvement and three Native runs failed. Its raw evidence is
retained separately and does not replace the selected matrix.

Static faux-provider declaration measurements remain distinct: Direct costs
1,888 tokens in default mode and 3,057 in codemode-only; Native costs 530 and
733 respectively. They inform the first request only.

Real Pi tests cover `tool_search` activation, codemode execution, nested
`ctx.executeTool()` events and a third-party permission block. The observer
sees real shell names and parent tool call IDs.

## Consequences

- Default-mode callers accept one discovery step for operations beyond start.
- Codemode callers keep complete schemas and avoid mandatory discovery.
- Result compaction and workflow changes must use fresh paired measurements;
  they cannot reuse this ADR as proof that every later interface is cheaper.
- Phase 7 can remove the benchmark override and any remaining legacy ABI only
  after migration documentation is complete.
