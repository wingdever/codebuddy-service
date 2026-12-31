"use strict";

// A persistent ACP session for human↔worker conversation. The child process
// stays alive across multiple prompts until close(). Each sessionUpdate is
// projected to a chat fact and handed to onUpdate. No MCP server is mounted.

import { openAcpSession } from "./acp-session.js";
import { projectUpdate } from "./progress.js";

export async function openChatSession({
  worker,
  cwd,
  resumeSessionId = null,
  onUpdate = null,
  logger = console,
  timeoutMs = 30 * 60 * 1000,
} = {}) {
  let turnText = "";
  const session = await openAcpSession({
    worker,
    cwd,
    resumeSessionId,
    logger,
    timeoutMs,
    onUpdate: (update) => {
      if (typeof onUpdate !== "function") return;
      const fact = projectUpdate(update);
      if (fact && fact.kind === "text") turnText += fact.text || "";
      if (fact) onUpdate(fact);
    },
  });

  async function prompt(text, { signal = null } = {}) {
    turnText = "";
    try {
      const result = await session.prompt(text, { signal });
      return { stopReason: result.stopReason, text: turnText };
    } catch (err) {
      if (signal && signal.aborted) return { stopReason: "cancelled", text: turnText };
      throw err;
    }
  }

  return {
    sessionId: session.sessionId,
    cwd,
    resumed: session.resumed === true,
    prompt,
    close: session.close,
  };
}

export default { openChatSession };
