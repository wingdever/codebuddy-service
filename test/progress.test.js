"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";
import { projectUpdate } from "../src/progress.js";

test("projectUpdate keeps text, reasoning and tool-call facts with input and result", () => {
  assert.deepEqual(
    projectUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } }),
    { kind: "text", text: "working" },
  );
  assert.deepEqual(
    projectUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } }),
    { kind: "reasoning", text: "thinking" },
  );
  assert.deepEqual(
    projectUpdate({ sessionUpdate: "tool_call", toolCallId: "c1", title: "read", rawInput: { path: "a.txt" } }),
    { kind: "tool_call", toolCallId: "c1", name: "read", status: "pending", input: { path: "a.txt" }, result: null },
  );
  const update = projectUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    name: "read",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "hello" } }],
  });
  assert.deepEqual(update, {
    kind: "tool_call", toolCallId: "c1", name: "read", status: "completed", input: null, result: "hello",
  });
  const raw = projectUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: { lines: 3 } });
  assert.deepEqual(raw.result, { lines: 3 });
  assert.equal(projectUpdate({ sessionUpdate: "session_info_update", _meta: {} }), null);
  assert.equal(projectUpdate(null), null);
});
