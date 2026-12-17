// @ts-check
/**
 * Data-only declaration from PR #12's src/lean.ts.
 *
 * Source revision: f79b24f9e155addfd73e743f0ea1a7244bc321cd
 * https://github.com/Zhuocheng-Lang/pi-async-shell/pull/12
 *
 * Only the provider-facing declaration fields are stored here as data. No code
 * from the PR is imported or executed; its output schema is built from the
 * current checkout's registered tools in bench/exposure.ts.
 */
export const LEAN_PR12_REVISION = "f79b24f9e155addfd73e743f0ea1a7244bc321cd";
export const LEAN_FACADE_NAME = "shell";
export const LEAN_FACADE_DESCRIPTION =
  "Start and supervise asynchronous shell executions: a dev server, slow build, test suite or interactive CLI that outlives the turn. Logs are durable and searchable, op=await waits for readiness without polling, and send drives a pty. Keep bash for commands that finish quickly.";
export const LEAN_FACADE_SNIPPET =
  "Run and supervise async shell executions whose output outlives the turn";
export const LEAN_FACADE_GUIDELINES = [
  "shell: use op=start for slow, parallel or durable work, and keep bash for commands that finish within two seconds.",
  "shell: read the log with op=read (op=help shows its grep mode) instead of piping through tail, head or grep, and use op=await instead of polling op=status.",
  'shell: op=help with input "start" shows every parameter and the current shell policy.',
];
export const LEAN_FACADE_PARAMETERS = {
  type: "object",
  properties: {
    op: {
      type: "string",
      enum: ["start", "await", "read", "promote", "send", "cancel", "status", "help"],
      description:
        "start runs a command; await waits on a handle; read pages a log or PTY view; send writes to a PTY; promote, cancel and status control a handle; help shows an operation's full parameters.",
    },
    id: {
      anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
      description: "Handle id, or a list of them for await and cancel.",
    },
    command: { type: "string", description: "start: the command to run." },
    text: { type: "string", description: "send: literal input for a pty execution." },
    input: {
      type: "string",
      description: "JSON object string for other parameters; explicit fields win.",
    },
  },
  required: ["op"],
} as const;

