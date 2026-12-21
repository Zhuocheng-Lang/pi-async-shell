# AGENTS.md

Project rules for pi-async-shell. They replace `/home/ckbc/Programs/school/AGENTS.md` for this directory.

## Comments

Keep a comment only when it proves one of these:

1. Legal header: the `SPDX-FileCopyrightText` and `SPDX-License-Identifier` lines.
2. Behavior forced by an external dependency, platform, vendor, protocol, regulation, or standard that this repository cannot change.
3. Tool directive: `@ts-expect-error`, `prettier-ignore`, source-encoding marker, or another directive the tool consumes. Keep a lint suppression only when the rule is faulty, pedantic, or style-only.
4. Public API contract the signature cannot express: unit, range, invariant, error behavior, side effect, or call order.
5. Link to an issue, RFC, ADR, or spec for a constraint the code cannot express.

Delete comments that restate code, a type, or a unit; section banners and dividers; dates, PR numbers, "used to", or "moved from" history; test step narration; and TODO, FIXME, or temporary notes. Open work belongs in an issue or `.pi/TODO.md`.

Encode a surprise instead of commenting on it: rename the symbol, extract a named guard, enforce the constraint with a type, pin the invariant with a test, handle the error, delete the dead path, or move unfinished behavior out as open work. Reshape an empty block whose only statement is a comment so the comment goes away.

## Verify comment deletions

Compare comment-free token or AST output before and after for every comment-only edit, then run `pnpm typecheck` and the affected test files. Run `pnpm verify` before a commit that changes code.

`docs/` and `README*.md` are documentation rather than code comments. The comment bullet in `CONTRIBUTING.md` ("Comments explain why a decision was made") is replaced by this section; the rationale lives in the ADR, design doc, or `docs/implementation-notes.md` that owns the decision.
