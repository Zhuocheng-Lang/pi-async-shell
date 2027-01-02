# RFC 0005. Measure shell tool exposure before changing the execution contract

- **Status:** Accepted
- **Decisions:** [ADR 0018](../adr/0018-select-exposure-by-measured-task-cost.md), [ADR 0021](../adr/0021-gate-deferred-exposure-on-active-tool-search.md), and [ADR 0022](../adr/0022-simplify-shell-tool-parameters.md)
- **Author:** pi-async-shell maintainers
- **Design:** [Tool contracts and completion](../design/03-execution-model-and-primitives.md), sections 3 and 4
- **Spec:** [Handle lifecycle](../../spec/README.md) (unchanged)

## Problem

The seven declarations repeat on requests that never run a command.
[ADR 0014](../adr/0014-budget-the-model-facing-tool-declaration-surface.md)
budgets the current interface. [Dev380's PR #12](https://github.com/Zhuocheng-Lang/pi-async-shell/pull/12)
moves detail into a help operation. A smaller first request can still cost more
if a model has to look up a parameter, retry a call or read a large result.

## Proposal

Phase 0 measured three ways to expose the same seven operations, and the
exposure decisions landed in ADR 0018 and ADR 0021. The original Phase 1 draft
proposed keeping every observable parameter unchanged; ADR 0022 later replaced
that assumption with the simplified parameter contract and the waking
`/async-shell run` behaviour. The execution invariants below still apply to
the simplified inputs.

| Candidate | Visible at startup | Later access |
|---|---|---|
| Direct (control) | Seven current tools | Each tool has its own schema. |
| Lean (PR #12) | One `shell` dispatcher | `op=help` returns a schema. Advanced fields travel in a JSON string. |
| Native (candidate) | Current `shell_start` plus a `jobs` namespace in codemode | Pi exposes six deferred tools through discovery and typed script calls. |

The native experiment retains the start contract to isolate the effect of
deferring the other operations. A later rename or smaller result is a separate
experiment. Pi must validate each operation and emit its real tool events.
A caller that requests readiness must never silently get a wait for exit.

## Alternatives

| Alternative | Cost | Reason to defer |
|---|---|---|
| Defer all seven | The first command may need a lookup. | Keep one path to start without discovery. |
| Trim result schemas | Scripts lose fields. | Ordinary provider declarations omit these schemas. |
| Replace the runtime now | Changes to delivery could mask routing errors. | First pin observable behaviour on the current runtime. |

## Cost

Deferred tools depend on host support and discovery. Existing scripts refer
to tool names. A namespace change needs a migration decision even if the
process behaves identically. Lean adds parameter translation and a combined
result schema. Its cost in codemode can differ from its direct cost.

## Phase 0. Measurement protocol

The [benchmark guide](../../bench/README.md) separates the execution benchmark
from prompt measurements. Each comparison uses the same Pi version, input
schemas, budget and counting method. The Lean row identifies the exact source
revision. The report distinguishes a rendered catalogue from a live request.

Each candidate is compared with Direct in the same mode; no absolute token
number is a pass condition. A smaller surface that costs a lookup or a retry is
a loss, which is why the protocol ends in a task trial. Character estimates
cannot pass a token comparison. A missing renderer or provider trace means
unknown cost. The report keeps the skill cost separate when it is common to
all candidates.

A later provider trial must count the entire conversation, including tool
discovery, help, retries, results and notifications. The trial pairs identical
commands for quick exit, readiness, log search, PTY input, concurrent waits,
promotion, cancellation and invalid input. It records first-call success,
task completion, calls, elapsed time and input and output tokens separately.
The candidate must preserve task success and avoid extra lookups for a plain
start. A static saving alone does not select a default.

## Phase 1. Behaviour to preserve

Parameter names follow ADR 0022 (`notify`, fixed 1 s inline window, no
`until.since` or `shell_read` `mode: "all"`); the outcome and notification
guarantees are unchanged:

| Observation | Required result |
|---|---|
| An inline exit or a terminal wait reports the outcome | No second completion notice for that outcome. |
| A wait expires, aborts or observes readiness or output | The job can continue. A later unreported exit still qualifies for notification. |
| Two waits overlap on a handle | Releasing one wait cannot steal an outcome from the other. |
| A wait for any job returns | An unreported sibling keeps its own completion. |
| A start request repeats | One execution and one identity. |
| A session job becomes a workspace job | Promotion keeps the handle, process and logs. |
| A caller supplies a stream, condition, offset or PTY binding | The observable result reflects that choice. |
| A script consumes a result | Structured data matches the declared output contract. |

The [evidence map](../implementation-notes.md#2-evidence) points to tests at
the tool boundary and below it. Two rows were unproven before this RFC and now
have a test of their own: `tests/extension-e2e.test.ts` covers concurrent waits
on one handle and a wait that expires before the exit, and
`tests/exposure-contract.test.ts` holds the interface contracts above. These tests describe current guarantees,
not proposed names. They make no claim of atomic notification across crashes.

## Open questions

1. Can every supported host discover the six operations without an extra
   permanent declaration?
2. Do the savings survive a real provider session with codemode enabled?
3. Which existing callers require a migration path for renamed tools?

## Evidence

### Phase 0 result, Pi 1.10.0

Both runs use `o200k_base` through `js-tiktoken`, and each figure is the
difference from the same host with no shell tools registered. The provider
figures come from the system message Pi actually sends to a local faux
provider, so they include the codemode catalogue and the namespace summary
but no network traffic. The codemode column counts the rendered catalogue.

| Candidate | Default mode | `codemode.mode: "only"` |
|---|---:|---:|
| Direct, seven tools | 1,888 | 3,057 |
| Lean, PR #12 facade | 344 | 1,603 |
| Native, `shell_start` plus six deferred | 530 | 733 |
| Deferred, all seven behind one namespace | 0 | 26 |

| Candidate | Visible names | Catalogue characters |
|---|---|---:|
| Direct | seven | 11,656 |
| Lean | `shell` | 5,869 |
| Native | `shell_start`, namespace `jobs` | 2,985 |
| Deferred | namespace `jobs` | 107 |

Three conclusions follow from the measurements.

Lean is cheapest in default mode and the most expensive non-control candidate
in codemode-only mode. Its facade signature is still a declaration, and its
codemode cost is about twice the native one.

Native beats Lean by a factor of 2.2 in codemode-only mode and costs 186 tokens more
in default mode. Deferring every operation measures 26 tokens in codemode-only
mode and leaves discovery to `tool_search` on the first use.

The deferred row needs one caveat. In default mode it measures zero because a
`deferred` tool is listed nowhere until a caller asks: the codemode catalogue is
not loaded, and `tool_search` carries the discovery cost in a tool the host
already pays for. Its 26-token figure is a namespace line, not a cheaper way to
advertise seven schemas.

The deferred row is the lower bound, not a recommendation. It trades guaranteed
first-call success for a startup cost near zero. Whether that trade is good is
the provider trial's question, not this table's.

[The existing baseline](0003-context-budget-for-tool-declarations.md) explains
the accounting units. The PR's Pi 1.7 figures are historical, not measurements
on this checkout. A decision about the default requires a new ADR after the
comparison and contract tests.
