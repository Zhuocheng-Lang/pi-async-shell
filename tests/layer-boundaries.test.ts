// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { auditLayerSource, auditLayers } from "../scripts/check-layer-boundaries.ts";

test("Kernel and Application have no Pi host or adapter imports", () => {
  assert.deepEqual(auditLayers(), []);
});

test("the layer gate rejects direct Pi host imports and adapter references", () => {
  assert.deepEqual(
    auditLayerSource(
      "src/application/example.ts",
      'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\n' +
        'import { StringEnum } from "@earendil-works/pi-ai";\n' +
        'import extension from "../extension.ts";\n' +
        'import { describeHandle } from "../presentation.ts";\n' +
        'import { mountFeedback } from "../feedback/mount.ts";',
    ),
    [
      "src/application/example.ts imports Pi host API @earendil-works/pi-coding-agent",
      "src/application/example.ts imports Pi host API @earendil-works/pi-ai",
      "src/application/example.ts imports Pi adapter ../extension.ts",
      "src/application/example.ts imports Pi adapter ../presentation.ts",
      "src/application/example.ts imports Pi adapter ../feedback/mount.ts",
    ],
  );
});

test("the layer gate rejects a Kernel dependency on Application", () => {
  assert.deepEqual(
    auditLayerSource("src/core/example.ts", 'import { ShellService } from "../application/shell-service.ts";'),
    ["src/core/example.ts imports Application ../application/shell-service.ts"],
  );
  assert.deepEqual(
    auditLayerSource("src/application/example.ts", 'import { x } from "../other/helper.ts";'),
    ["src/application/example.ts imports ../other/helper.ts, outside the Application layer"],
  );
});

test("the layer gate rejects any dependency outside the allowlist", () => {
  assert.deepEqual(
    auditLayerSource(
      "src/core/example.ts",
      'import { readFileSync } from "node:fs";\n' +
        'import { readFileSync as again } from "fs";\n' +
        'import { Something } from "some-package";\n' +
        'import { render } from "../tui.ts";',
    ),
    [
      "src/core/example.ts imports external package some-package, outside the Kernel layer",
      "src/core/example.ts imports ../tui.ts, outside the Kernel layer",
    ],
  );
  assert.deepEqual(
    auditLayerSource(
      "src/application/example.ts",
      'import type { ShellHandle } from "../core/types.ts";\n' +
        'import { awaitView } from "./result-views.ts";\n' +
        'import { z } from "zod";',
    ),
    ["src/application/example.ts imports external package zod, outside the Application layer"],
  );
  assert.deepEqual(
    auditLayerSource("src/core/supervisor/pty-supervisor.mjs", 'import pty from "node-pty";'),
    [],
    "the declared optional native dependency stays allowed in Kernel",
  );
});
