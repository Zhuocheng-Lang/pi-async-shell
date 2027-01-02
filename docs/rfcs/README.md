# Requests for Comments

`docs/design/` is normative and `docs/adr/` is decided. An RFC is where a design
is argued before either is true.

## When to open one

Open an RFC for a change that does any of these:

- adds or removes a tool, a scope, a binding or a lifecycle state;
- changes a crash-recovery, ownership or replay contract (C1 to C10, R1 to R4);
- needs a modelling or measurement argument rather than a paragraph.

Everything smaller goes straight to an ADR or to a design edit.

## Lifecycle

| Status | Meaning |
|---|---|
| `Draft` | Under the author's hand. Not ready for review. |
| `Review` | Ready for comment. The RFC says what kind of comment it wants. |
| `Accepted` | Merged into `docs/design/`. The RFC stays as the record and links to its ADR. |
| `Rejected` | Not taken. The reasoning is kept, because the next person will ask again. |
| `Withdrawn` | Accepted and shipped once, then retired by a later decision. The file stays and links the ADR that retired it. |

A numbered RFC is never deleted. Number it, link it, leave it. Retiring an
accepted one means marking it `Withdrawn` and linking the ADR that retired it,
never removing the file.

## Index

| RFC | Subject | Status |
|---|---|---|
| [0001](0001-agent-experience-feedback.md) | Agent experience feedback via deterministic friction observation | Withdrawn |
| [0002](0002-node-pty-pty-backend.md) | Replace the `script(1)` PTY wrapper with node-pty | Draft |
| [0003](0003-context-budget-for-tool-declarations.md) | Cut the model-facing prompt surface of the seven shell tools | Accepted |
| [0004](0004-windows-platform-support.md) | Windows support, phase 1: Git Bash, node-pty, stdin owner watch | Accepted |
| [0005](0005-shell-exposure-and-contracts.md) | Compare direct, Lean and deferred tools against one execution contract | Accepted |
| [0006](0006-windows-job-object-containment.md) | Windows Job Object containment and kernel accounting | Accepted |

## Modelling a proposal

A concurrency proposal is easier to judge as a state machine than as prose. The
Quint specifications under `spec/` are the working model: copy one, change the
invariant, and let the simulator produce the counterexample. `spec/README.md`
lists the commands. An RFC that changes ownership, promotion or cancellation
should link the spec it was checked against.
