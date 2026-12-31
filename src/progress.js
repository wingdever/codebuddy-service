"use strict";

// Project an ACP session/update into a compact progress fact for the router
// UI and direct chat history. Only facts that help a human judge a running
// worker are kept: the text a worker writes, its reasoning, and tool calls
// with their state, input and result. Unknown ACP extensions (the _meta
// fields, team updates, config changes) are ignored.

function toolResult(value) {
  if (value === undefined || value === null) return null;
  const content = value.content;
  if (content === undefined || content === null) return null;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (!item) continue;
      if (typeof item === "string") { parts.push(item); continue; }
      if (item.type === "content" && item.content) {
        if (item.content.type === "text" && typeof item.content.text === "string") parts.push(item.content.text);
        else parts.push(JSON.stringify(item.content));
      } else if (item.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
      } else {
        parts.push(JSON.stringify(item));
      }
    }
    return parts.join("\n");
  }
  return typeof content === "string" ? content : JSON.stringify(content);
}

function toolName(update) {
  return update.name
    || (update._meta && update._meta["codebuddy.ai/toolName"])
    || update.title
    || "";
}

export function projectUpdate(update) {
  if (!update || typeof update !== "object") return null;
  const kind = update.sessionUpdate || update.update;
  if (kind === "agent_message_chunk") {
    const content = update.content;
    if (content && content.type === "text" && typeof content.text === "string") {
      return { kind: "text", text: content.text };
    }
    return null;
  }
  if (kind === "agent_thought_chunk") {
    const content = update.content;
    if (content && content.type === "text" && typeof content.text === "string") {
      return { kind: "reasoning", text: content.text };
    }
    return null;
  }
  if (kind === "tool_call") {
    return {
      kind: "tool_call",
      toolCallId: update.toolCallId || null,
      name: toolName(update),
      status: update.status || "pending",
      input: update.rawInput !== undefined ? update.rawInput : null,
      result: null,
    };
  }
  if (kind === "tool_call_update") {
    return {
      kind: "tool_call",
      toolCallId: update.toolCallId || null,
      name: toolName(update),
      status: update.status || "in_progress",
      input: update.rawInput !== undefined ? update.rawInput : null,
      result: update.rawOutput !== undefined && update.rawOutput !== null
        ? update.rawOutput
        : toolResult(update),
    };
  }
  return null;
}

export default { projectUpdate };
