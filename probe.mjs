import assert from "node:assert/strict";
import { existsSync } from "node:fs";

const lane = process.env.CASE;
assert.ok(lane === "main" || lane === "pr-head");
const { emitAgentEvent, onAgentEventForRun } = await import("./src/infra/agent-events.ts");
const { setGatewayDedupeEntry } = await import("./src/gateway/agent-turn/agent-job.ts");
const waitModule = existsSync("./src/gateway/server-methods/agent-wait.ts")
  ? "./src/gateway/server-methods/agent-wait.ts"
  : "./src/gateway/server-methods/agent.ts";
const { agentWaitHandler } = await import(waitModule);

const runId = "run-settled-missing-answer-before-rpc-completion";
const key = "agent:" + runId;
const dedupe = new Map();
const context = {
  dedupe: new Map(),
  getRuntimeConfig: () => ({}),
  chatAbortControllers: new Map(),
  chatQueuedTurns: new Map(),
};
const error = "No answer was returned. Note: some tool actions may have already been executed — please verify before retrying.";
const endedAt = Date.now();
const startedAt = endedAt - 100;
const rpcAt = endedAt + 100;
const events = [];
const unsubscribe = onAgentEventForRun(runId, ({ stream, data }) => {
  if (stream === "assistant" || (stream === "lifecycle" && ["end", "error"].includes(data.phase))) {
    events.push([stream, data.phase]);
  }
});

async function wait() {
  const calls = [];
  await agentWaitHandler({
    req: { type: "req", id: runId, method: "agent.wait" },
    params: { runId, timeoutMs: 0 },
    respond: (...args) => calls.push(args),
    context,
    client: null,
    isWebchatConnect: () => false,
  });
  assert.equal(calls.length, 1);
  const [ok, result] = calls[0];
  assert.equal(ok, true);
  assert.equal(result.runId, runId);
  assert.equal(result.status, "error");
  assert.equal(result.terminalReply, undefined);
  assert.equal(result.payloads, undefined);
  return result;
}

try {
  setGatewayDedupeEntry({ dedupe, key, entry: { ts: startedAt, ok: true, payload: { runId, status: "accepted" } } });
  emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", status: "error", executionSettled: true, startedAt, endedAt, error } });
  const before = await wait();
  console.log("Before RPC:", JSON.stringify(before));
  assert.equal(before.error, error);
  assert.equal(before.startedAt, startedAt);
  assert.equal(before.endedAt, endedAt);
  assert.deepEqual(events, [["lifecycle", "error"]]);

  setGatewayDedupeEntry({ dedupe, key, entry: { ts: rpcAt, ok: false, payload: { summary: "failed" } } });
  assert.deepEqual(dedupe.get(key)?.payload, { summary: "failed" });
  const after = await wait();
  console.log("After RPC:", JSON.stringify(after));
  console.log("Observed assistant/terminal lifecycle events:", JSON.stringify(events));
  assert.deepEqual(events, [["lifecycle", "error"]]);

  if (lane === "main") {
    assert.deepEqual(after, { ...before, error: "failed", endedAt: rpcAt });
    console.log("Confirmed negative control: main loses the original error and end timestamp.");
  } else {
    assert.deepEqual(after, before);
    console.log("PASS: PR head preserves the settled error and original end timestamp.");
  }
} finally {
  unsubscribe();
}
console.log(`PROBE_VERIFIED ${lane} ${process.env.SOURCE_SHA}`);
