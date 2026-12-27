# 0021. Gate deferred exposure on an active tool_search

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/design/03-execution-model-and-primitives.md` §3

## Context

Pi registers its built-in `tool_search` and `codemode` tools with `defaultActive: false`
(`dist/extensions/tool-search/index.js` and `dist/extensions/codemode/index.js` in
`pi-coding-agent`). On a fresh installation `defaultTools` is unset, so the active set is
`read`, `bash`, `edit`, and `write`. Neither discovery tool is declared to the model.

[ADR 0018](0018-select-exposure-by-measured-task-cost.md) deferred six of the seven shell
tools under the `jobs` namespace whenever `codemode.mode` was not `"only"`. Its default in
Pi settings is `"on"`, so deferred exposure became the default in every non-codemode-only
session. Both the paired benchmark (`bench/exposure-tasks.ts`) and the real-host end-to-end
test (`tests/extension-e2e.test.ts`) enabled `tool_search` explicitly in `defaultTools`.
They therefore never measured the fresh default configuration.

In that configuration, Pi activates neither `tool_search` nor `codemode` on another
extension's behalf; only the MCP extension does that for MCP tools (`dist/extensions/mcp/index.js`).
A tool with `exposure: "deferred"` is neither activated on registration nor named in the
codemode section (`dist/extensions/codemode/tool.js`). A direct model call misses the active
tool list and fails with `Tool shell_await not found` (or another `shell_*` name), while a
direct call to `tool_search` fails with `Tool tool_search not found`. The `jobs` namespace
instructions also direct callers to `tool_search`, which cannot run while inactive.

This is the constraint [ADR 0014](0014-budget-the-model-facing-tool-declaration-surface.md)
and RFC 0003 section 4.6 already identified: a deferred tool with no active discovery tool
is unreachable, and an option that is off by default cannot gate a default surface.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Force `tool_search` active with `pi.setActiveTools()` | Overrides `defaultTools` and runtime tool toggles, re-adds `tool_search` when a user removes it, and still charges a discovery round trip | Changes host tool selection behind the user's settings |
| Use `codemode` exposure when `codemode` is active and `tool_search` is not | Works for script callers in that combination, but still fails when neither is active, and enlarges the codemode catalogue | Adds a second discovery policy without fixing fresh default |
| Keep `native` deferred exposure only while `tool_search` is active; otherwise select all seven `direct` | Sessions without `tool_search` pay the full seven-tool declaration cost | **Taken.** |

## Decision

When `PI_ASYNC_SHELL_EXPOSURE` is `direct`, or is unset and `codemode.mode` is `"only"`, all
seven tools register with `direct` exposure. Otherwise, `native` selects `deferred` exposure
for `shell_await`, `shell_read`, `shell_promote`, `shell_send`, `shell_cancel`, and
`shell_status` in the `jobs` namespace only when `pi.getActiveTools()` includes
`tool_search`. Without an active `tool_search` — including an explicit
`PI_ASYNC_SHELL_EXPOSURE=native` request — the policy falls back to all seven `direct`.

The factory registers the candidate `native` definitions at load because action methods
are unavailable then. Both `session_start` and `before_agent_start` re-evaluate the
selection and call `registerTools()` only when the resolved exposure changes. Re-registering
a `direct` tool after `deferred` lets Pi activate it on registration; tools that `tool_search`
already loaded stay in Pi's active tool names across re-registration. The extension never
calls `pi.setActiveTools()` and never enables `tool_search` or `codemode` itself.

ADR 0018's codemode-only choice and its selection of `native` for `tool_search`-enabled
default sessions remain in force; this ADR narrows the condition under which `native`
applies to the host state its measurements used.

## Consequences

- Fresh default Pi sessions declare all seven tools directly and call them without
  discovery. `tool_search` and `codemode` stay inactive unless the user enables them.
- Sessions that enable `tool_search` keep the smaller first-request surface and the
  `jobs` discovery flow measured in ADR 0018. Its namespace instructions now name a
  `tool_search` tool that is guaranteed active while the tools are deferred.
- A user who turns `tool_search` off mid-session gets all seven tools re-registered as
  `direct` before the next model run, so already unloaded tools do not become unreachable.
- In default mode without `tool_search`, first-request tool declarations cost the Direct
  figure (1,888 tokens in the RFC 0005 measurement) rather than the Native figure (530).
  Reachability replaces the first-request saving outside `tool_search` sessions.

## Evidence

Verified against Pi 1.10.0 and Pi 1.12.0 with `createToolSearchExtension()` and
`createCodemodeExtension()` loaded and left inactive. Before the change, the fresh-default
session declared only `shell_start` and returned `Tool shell_await not found` and
`Tool tool_search not found`; after the change all seven tools are active and complete a
start, wait, and read sequence without activating either discovery tool.

Evidence: `extension-e2e.test.ts` — "a fresh default host keeps every shell tool callable without tool_search or codemode"; `extension-sessions.test.ts` — "deferred tools are used only while tool_search is active to discover them".
