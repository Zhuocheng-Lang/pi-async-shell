import assert from "node:assert/strict";
import { test } from "node:test";
import { auditLayerSource, auditLayers } from "../scripts/check-layer-boundaries.mjs";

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
});
