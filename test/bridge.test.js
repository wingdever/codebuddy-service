"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { startWorkerBridge } from "../src/runtime.js";

function fakeDb() {
  const rows = [];
  const chats = new Map();
  const messages = [];
  const events = [];
  let seq = 0;
  return {
    rows,
    chats,
    messages,
    events,
    run(sql, params = []) {
      if (/CREATE TABLE|ALTER TABLE/.test(sql)) return { changes: 0 };
      if (/INSERT INTO chat_events/.test(sql)) {
        const [sessionId, eventSeq, turn, kind, payload, createdAt] = params;
        events.push({ session_id: sessionId, seq: eventSeq, turn, kind, payload, created_at: createdAt });
        return { changes: 1 };
      }
      if (/DELETE FROM chat_events/.test(sql)) {
        const before = events.length;
        for (let i = events.length - 1; i >= 0; i--) if (events[i].session_id === params[0]) events.splice(i, 1);
        return { changes: before - events.length };
      }
      if (/DELETE FROM chat_messages/.test(sql)) {
        const before = messages.length;
        for (let i = messages.length - 1; i >= 0; i--) if (messages[i].session_id === params[0]) messages.splice(i, 1);
        return { changes: before - messages.length };
      }
      if (/DELETE FROM chat_sessions/.test(sql)) {
        return { changes: chats.delete(params[0]) ? 1 : 0 };
      }
      if (/INSERT INTO chat_sessions/.test(sql)) {
        const [id, workspaceId, instance, cwd, acpSessionId, title, createdAt, updatedAt] = params;
        chats.set(id, {
          id, workspace_id: workspaceId, instance, cwd, acp_session_id: acpSessionId,
          title, created_at: createdAt, updated_at: updatedAt,
        });
        return { changes: 1 };
      }
      if (/INSERT INTO chat_messages/.test(sql)) {
        messages.push({ session_id: params[0], role: params[1], content: params[2], created_at: params[3] });
        return { changes: 1 };
      }
      if (/UPDATE chat_sessions SET title = \?/.test(sql)) {
        const row = chats.get(params[1]);
        if (row) row.title = params[0];
        return { changes: 1 };
      }
      if (/UPDATE chat_sessions SET updated_at = \?/.test(sql)) {
        const row = chats.get(params[1]);
        if (row) row.updated_at = params[0];
        return { changes: 1 };
      }
      if (/UPDATE chat_sessions SET acp_session_id = \?/.test(sql)) {
        const row = chats.get(params[2]);
        if (row) { row.acp_session_id = params[0]; row.updated_at = params[1]; }
        return { changes: 1 };
      }
      seq += 1;
      rows.push({
        seq,
        assignment_id: params[0],
        status: params[1],
        summary: params[2],
        acp_session_id: params[3],
        session_key: params[4],
        resumed: params[5],
        session_replaced: params[6],
        created_at: params[7],
      });
      return { lastInsertRowid: seq, changes: 1 };
    },
    all(sql, params = []) {
      if (/PRAGMA table_info/.test(sql)) {
        return [
          { name: "acp_session_id" },
          { name: "session_key" },
          { name: "resumed" },
          { name: "session_replaced" },
        ];
      }
      if (/SELECT title FROM chat_sessions WHERE id = \?/.test(sql)) {
        const row = chats.get(params[0]);
        return row ? [{ title: row.title }] : [];
      }
      if (/SELECT id, workspace_id, instance, cwd, acp_session_id FROM chat_sessions WHERE id = \?/.test(sql)) {
        const row = chats.get(params[0]);
        return row ? [row] : [];
      }
      if (/SELECT id, workspace_id, instance, cwd, acp_session_id, title, created_at, updated_at FROM chat_sessions ORDER BY/.test(sql)) {
        return [...chats.values()].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      }
      if (/SELECT role, content, created_at FROM chat_messages WHERE session_id = \?/.test(sql)) {
        return messages.filter((m) => m.session_id === params[0]);
      }
      if (/SELECT COALESCE\(MAX\(seq\), 0\) AS max_seq, COALESCE\(MAX\(turn\), 0\) AS max_turn FROM chat_events/.test(sql)) {
        const own = events.filter((e) => e.session_id === params[0]);
        return [{
          max_seq: own.reduce((max, e) => Math.max(max, e.seq), 0),
          max_turn: own.reduce((max, e) => Math.max(max, e.turn), 0),
        }];
      }
      if (/SELECT payload FROM chat_events WHERE session_id = \? AND seq > \? ORDER BY seq ASC/.test(sql)) {
        return events
          .filter((e) => e.session_id === params[0] && e.seq > params[1])
          .sort((a, b) => a.seq - b.seq)
          .map((e) => ({ payload: e.payload }));
      }
      if (/SELECT seq FROM chat_events WHERE session_id = \? AND seq = \?/.test(sql)) {
        return events.filter((e) => e.session_id === params[0] && e.seq === params[1]).map((e) => ({ seq: e.seq }));
      }
      const since = Number(params[0] || 0);
      return rows.filter((row) => row.seq > since);
    },
    close() {},
  };
}

async function readFrames(response, count, timeoutMs = 3000) {
  const frames = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const timer = setTimeout(() => reader.cancel(), timeoutMs);
  try {
    let buffer = "";
    while (frames.length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while (frames.length < count && (index = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = block.split("\n").find((entry) => entry.startsWith("data:"));
        if (line) frames.push(JSON.parse(line.slice(5).trim()));
      }
    }
  } finally {
    clearTimeout(timer);
    try { await reader.cancel(); } catch (_) {}
  }
  return frames;
}

function fakeWorkerSessions(respond, { resume = false } = {}) {
  const opened = [];
  const openWorkerSession = async ({ worker, cwd, resumeSessionId = null }) => {
    const record = {
      id: resumeSessionId && resume ? resumeSessionId : `acp-${opened.length + 1}`,
      cwd,
      prompts: [],
      worker,
      resumeSessionId,
    };
    opened.push(record);
    return {
      sessionId: record.id,
      cwd,
      resumed: Boolean(resumeSessionId && resume),
      prompt: async (text) => {
        record.prompts.push(text);
        return respond({ record, text, cwd });
      },
      cancel: async () => {},
      close: async () => { record.closed = true; },
    };
  };
  return { opened, openWorkerSession };
}

function bridgeDeps(db, openWorkerSession, openChatSession = null) {
  return {
    acquireLock: () => ({ ok: true, file: "/tmp/worker-bridge-test.lock", pid: 1 }),
    releaseLock: () => {},
    ensureToken: () => "bridge-token",
    createSqlite: async () => db,
    openWorkerSession,
    ...(openChatSession ? { openChatSession } : {}),
  };
}

const headers = { Authorization: "Bearer bridge-token", "Content-Type": "application/json" };

test("worker bridge marks a missing resumed session and can close it", async () => {
  const db = fakeDb();
  const sessions = fakeWorkerSessions(({ record, text }) => ({
    stopReason: "end_turn",
    acpSessionId: record.id,
    finalText: `turn: ${text}`,
  }), { resume: false });
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy/resume",
    worker: { id: "codebuddy/resume", command: "codebuddy", args: [] },
    token: "bridge-token",
    deps: bridgeDeps(db, sessions.openWorkerSession),
  });
  try {
    await fetch(`${bridge.url}/assignments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        assignmentId: "a-resume",
        prompt: "continue after restart",
        cwd: { path: "work", machine: "remote" },
        sessionKey: "task:t-2",
        resumeSessionId: "acp-old",
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sessions.opened[0].resumeSessionId, "acp-old");
    assert.equal(sessions.opened[0].id, "acp-1", "the fake agent did not resume the old id");
    assert.equal(db.rows[0].resumed, 0);
    assert.equal(db.rows[0].session_replaced, 1);

    const closed = await fetch(`${bridge.url}/task-sessions/${encodeURIComponent("task:t-2")}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).closed, true);
    assert.equal((await (await fetch(`${bridge.url}/health`)).json()).sessions, 0);
  } finally {
    await bridge.stop();
  }
});

test("worker bridge returns the ACP final output as the report", async () => {
  const db = fakeDb();
  const worker = { id: "codebuddy/test", command: "codebuddy", args: ["--acp"], endpoint: "http://unused" };
  const sessions = fakeWorkerSessions(({ record, text, cwd }) => ({
    stopReason: "end_turn",
    acpSessionId: record.id,
    finalText: `bridge ok: ${text} @ ${cwd}`,
  }));
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy/test",
    worker,
    port: 0,
    token: "bridge-token",
    deps: bridgeDeps(db, sessions.openWorkerSession),
  });

  try {
    const unauth = await fetch(`${bridge.url}/health`, { headers: { Authorization: "Bearer wrong" } });
    assert.equal(unauth.status, 200, "health is public like the channel service");

    const denied = await fetch(`${bridge.url}/assignments`, { method: "POST", body: "{}" });
    assert.equal(denied.status, 401);

    const health = await (await fetch(`${bridge.url}/health`)).json();
    assert.equal(health.workerId, worker.id);
    assert.deepEqual(health.features, ["instances", "assignments", "reports", "chat", "sessions"]);

    const posted = await fetch(`${bridge.url}/assignments`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        assignmentId: "assignment-1",
        prompt: "do work",
        cwd: { path: "relative-work", machine: "remote" },
      }),
    });
    assert.equal(posted.status, 202);
    assert.equal((await posted.json()).accepted, true);
    assert.equal(sessions.opened.length, 1);
    assert.equal(sessions.opened[0].cwd, path.resolve("relative-work"));
    assert.deepEqual(sessions.opened[0].prompts, ["do work"], "the bridge must not inject router instructions into the worker prompt");

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].status, "ready");
    assert.match(db.rows[0].summary, /bridge ok: do work/);
    assert.equal(db.rows[0].acp_session_id, "acp-1");
    assert.equal(db.rows[0].session_key, "assignment:assignment-1");
    assert.equal(db.rows[0].resumed, 0);
    assert.equal(db.rows[0].session_replaced, 0);
    assert.equal(sessions.opened[0].closed, true, "an assignment without sessionKey stays one-shot");

    const stream = await fetch(`${bridge.url}/assignments/subscribe?since=0`, {
      headers: { Authorization: "Bearer bridge-token" },
    });
    const frames = await readFrames(stream, 2);
    assert.equal(frames[0].type, "snapshot");
    assert.equal(frames[1].type, "report");
    assert.equal(frames[1].assignmentId, "assignment-1");
    assert.equal(frames[1].report.acpSessionId, "acp-1");
    assert.equal(frames[1].report.sessionKey, "assignment:assignment-1");
    assert.equal(frames[1].report.createdAt.length > 10, true);
  } finally {
    await bridge.stop();
  }
});

test("worker bridge closes an unhealthy session instead of reusing it", async () => {
  const db = fakeDb();
  let closed = false;
  let healthy = true;
  const openWorkerSession = async () => ({
    sessionId: "acp-bad",
    cwd: process.cwd(),
    resumed: false,
    prompt: async () => {
      healthy = false;
      throw new Error("prompt transport failure");
    },
    cancel: async () => {},
    close: async () => { closed = true; },
    isHealthy: () => healthy,
  });
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy/unhealthy",
    worker: { id: "codebuddy/unhealthy", command: "codebuddy", args: [] },
    token: "bridge-token",
    deps: bridgeDeps(db, openWorkerSession),
  });
  try {
    await fetch(`${bridge.url}/assignments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ assignmentId: "a-bad", prompt: "do work", sessionKey: "task:bad" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closed, true);
    assert.equal(db.rows[0].status, "failed");
    assert.equal((await (await fetch(`${bridge.url}/health`)).json()).sessions, 0);
  } finally {
    await bridge.stop();
  }
});

test("worker bridge keeps a session for the same sessionKey", async () => {
  const db = fakeDb();
  const sessions = fakeWorkerSessions(({ record, text }) => ({
    stopReason: "end_turn",
    acpSessionId: record.id,
    finalText: `turn: ${text}`,
  }));
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy/continue",
    worker: { id: "codebuddy/continue", command: "codebuddy", args: [] },
    token: "bridge-token",
    deps: bridgeDeps(db, sessions.openWorkerSession),
  });

  try {
    for (const [assignmentId, prompt] of [["a-1", "first"], ["a-2", "second"]]) {
      const posted = await fetch(`${bridge.url}/assignments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ assignmentId, prompt, cwd: { path: "work", machine: "remote" }, sessionKey: "task:t-1" }),
      });
      assert.equal(posted.status, 202);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sessions.opened.length, 1, "both Assignments must reuse one ACP session");
    assert.deepEqual(sessions.opened[0].prompts, ["first", "second"]);
    assert.equal(sessions.opened[0].closed, undefined, "a Task session stays live after a Report");
    assert.equal(db.rows.length, 2);
    assert.deepEqual(db.rows.map((row) => row.summary), ["turn: first", "turn: second"]);
    assert.equal(db.rows[1].acp_session_id, "acp-1");
    assert.equal(db.rows[1].session_key, "task:t-1");
    assert.equal(db.rows[1].resumed, 1);
    assert.equal(db.rows[1].session_replaced, 0);

    const health = await (await fetch(`${bridge.url}/health`)).json();
    assert.equal(health.sessions, 1);
  } finally {
    await bridge.stop();
  }
});

test("worker bridge keeps a chat session and streams chat frames", async () => {
  const db = fakeDb();
  const prompts = [];
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy/chat",
    worker: { id: "codebuddy/chat", command: "codebuddy", args: [] },
    token: "bridge-token",
    deps: bridgeDeps(db, fakeWorkerSessions(() => ({})).openWorkerSession, async ({ onUpdate }) => {
      onUpdate({ kind: "text", text: "hello" });
      return {
        sessionId: "chat-1",
        prompt: async (text) => { prompts.push(text); onUpdate({ kind: "text", text: "pong" }); return { stopReason: "end_turn" }; },
        close: async () => {},
      };
    }),
  });
  try {
    const stream = await fetch(`${bridge.url}/assignments/subscribe?since=0`, { headers });
    const opened = await fetch(`${bridge.url}/sessions`, { method: "POST", headers, body: "{}" });
    assert.equal(opened.status, 201);
    const sessionId = (await opened.json()).sessionId;
    assert.ok(sessionId);

    const sent = await fetch(`${bridge.url}/sessions/${sessionId}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ text: "ping" }),
    });
    assert.equal(sent.status, 200);
    assert.deepEqual(prompts, ["ping"]);

    const frames = await readFrames(stream, 5);
    assert.deepEqual(frames.map((frame) => frame.type), ["snapshot", "chat", "chat", "chat", "chat_end"]);
    assert.equal(frames[1].update.text, "hello");
    assert.equal(frames[2].update.kind, "user");
    assert.equal(frames[2].update.text, "ping");
    assert.equal(frames[3].update.text, "pong");
    assert.equal(frames[4].stopReason, "end_turn");

    const closed = await fetch(`${bridge.url}/sessions/${sessionId}`, { method: "DELETE", headers });
    assert.equal(closed.status, 200);
    const health = await (await fetch(`${bridge.url}/health`)).json();
    assert.equal(health.chatSessions, 0);
  } finally {
    await bridge.stop();
  }
});

test("worker bridge reports an empty final output as blocked", async () => {
  const db = fakeDb();
  const sessions = fakeWorkerSessions(({ record }) => ({
    stopReason: "end_turn",
    acpSessionId: record.id,
    finalText: "",
  }));
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy/fallback",
    worker: { id: "codebuddy/fallback", command: "codebuddy", args: [] },
    token: "bridge-token",
    deps: bridgeDeps(db, sessions.openWorkerSession),
  });
  try {
    await fetch(`${bridge.url}/assignments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ assignmentId: "assignment-2", prompt: "do work" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].status, "blocked");
    assert.match(db.rows[0].summary, /without producing a final output/);
  } finally {
    await bridge.stop();
  }
});

test("worker service owns instances over HTTP and resolves their workspace", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codebuddy-service-test-"));
  const configFile = path.join(dir, "codebuddy.json");
  const workspace = path.join(dir, "work");
  fs.mkdirSync(workspace);
  fs.writeFileSync(configFile, JSON.stringify({ host: "127.0.0.1", port: 0, instances: [] }));
  const db = fakeDb();
  const sessions = fakeWorkerSessions(({ record, text }) => ({
    stopReason: "end_turn",
    acpSessionId: record.id,
    finalText: `ok ${text}`,
  }));
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy",
    worker: { id: "codebuddy", command: "codebuddy", args: [] },
    token: "bridge-token",
    configFile,
    deps: bridgeDeps(db, sessions.openWorkerSession),
  });
  try {
    const created = await fetch(`${bridge.url}/instances`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workspace_id: 1, workspace, name: "work #1" }),
    });
    assert.equal(created.status, 201);
    const instance = await created.json();
    assert.equal(instance.id, "codebuddy:1:1");
    assert.equal(instance.workspace, workspace);

    const listed = await (await fetch(`${bridge.url}/instances`, { headers })).json();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].instance, 1);
    assert.equal(fs.existsSync(configFile), true);
    assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).instances.length, 1);

    const posted = await fetch(`${bridge.url}/assignments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ assignmentId: "a-inst", prompt: "do", workspace_id: 1, instance: 1 }),
    });
    assert.equal(posted.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sessions.opened.length, 1);
    assert.equal(sessions.opened[0].cwd, workspace);
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("service console: static page, cookie login, status, reports and instance delete", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codebuddy-service-console-"));
  const configFile = path.join(dir, "codebuddy.json");
  fs.writeFileSync(configFile, JSON.stringify({ host: "127.0.0.1", port: 0, instances: [] }));
  const db = fakeDb();
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy",
    worker: { id: "codebuddy", command: "codebuddy", args: [] },
    token: "bridge-token",
    configFile,
    deps: bridgeDeps(db, fakeWorkerSessions(() => ({})).openWorkerSession),
  });
  try {
    const page = await fetch(`${bridge.url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /CodeBuddy Service/);

    const denied = await fetch(`${bridge.url}/api/status`);
    assert.equal(denied.status, 401);

    const badLogin = await fetch(`${bridge.url}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong" }),
    });
    assert.equal(badLogin.status, 401);

    const login = await fetch(`${bridge.url}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "bridge-token" }),
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get("set-cookie") || "";
    assert.match(setCookie, /codebuddy_session=/);
    assert.match(setCookie, /HttpOnly/);
    const cookie = setCookie.split(";")[0];

    const status = await (await fetch(`${bridge.url}/api/status`, { headers: { Cookie: cookie } })).json();
    assert.equal(status.ok, true);
    assert.equal(status.instances, 0);
    assert.equal(typeof status.cliVersion, "string");
    assert.equal(typeof status.login.present, "boolean");

    const reports = await (await fetch(`${bridge.url}/api/reports`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(reports, []);

    const created = await fetch(`${bridge.url}/instances`, {
      method: "POST",
      headers: { ...headers, Cookie: cookie },
      body: JSON.stringify({ workspace_id: 1, workspace: dir }),
    });
    assert.equal(created.status, 201);
    const removed = await fetch(`${bridge.url}/instances/1/1`, { method: "DELETE", headers: { Cookie: cookie } });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).id, "codebuddy:1:1");
    assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).instances.length, 0);

    const auth = await (await fetch(`${bridge.url}/api/auth`, { headers: { Cookie: cookie } })).json();
    assert.equal(auth.authenticated, true);
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("chat sessions are listed with persisted messages and can be resumed", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codebuddy-service-chat-"));
  const configFile = path.join(dir, "codebuddy.json");
  fs.writeFileSync(configFile, JSON.stringify({ host: "127.0.0.1", port: 0, instances: [] }));
  const db = fakeDb();
  const worker = { id: "codebuddy", command: "codebuddy", args: [] };
  const openWorkerSession = fakeWorkerSessions(() => ({})).openWorkerSession;
  const seenResume = [];
  const openChatSession = async ({ worker: chatWorker, cwd, resumeSessionId = null, onUpdate }) => {
    seenResume.push(resumeSessionId);
    return {
      sessionId: resumeSessionId || "acp-chat-1",
      cwd,
      resumed: Boolean(resumeSessionId),
      prompt: async (text) => {
        onUpdate?.({ kind: "text", text: "echo:" });
        onUpdate?.({ kind: "text", text });
        return { stopReason: "end_turn", text: "echo:" + text };
      },
      close: async () => {},
    };
  };
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy",
    worker,
    token: "bridge-token",
    configFile,
    deps: { ...bridgeDeps(db, openWorkerSession, openChatSession) },
  });
  try {
    const instRes = await fetch(`${bridge.url}/instances`, {
      method: "POST", headers,
      body: JSON.stringify({ workspace_id: 1, workspace: dir, name: "work #1" }),
    });
    assert.equal(instRes.status, 201);

    const opened = await (await fetch(`${bridge.url}/sessions`, {
      method: "POST", headers, body: JSON.stringify({ workspace_id: 1, instance: 1 }),
    })).json();
    assert.ok(opened.sessionId);

    const prompted = await (await fetch(`${bridge.url}/sessions/${encodeURIComponent(opened.sessionId)}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ text: "hello" }),
    })).json();
    assert.equal(prompted.text, "echo:hello");

    const listed = await (await fetch(`${bridge.url}/sessions`, { headers })).json();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].sessionId, opened.sessionId);
    assert.equal(listed[0].title, "hello");
    assert.equal(listed[0].instanceName, "work #1");

    const messages = await (await fetch(`${bridge.url}/sessions/${encodeURIComponent(opened.sessionId)}/messages`, { headers })).json();
    assert.deepEqual(messages.map((m) => [m.role, m.content]), [["user", "hello"], ["assistant", "echo:hello"]]);

    await fetch(`${bridge.url}/sessions/${encodeURIComponent(opened.sessionId)}`, { method: "DELETE", headers });
    const resumed = await (await fetch(`${bridge.url}/sessions/${encodeURIComponent(opened.sessionId)}/resume`, {
      method: "POST", headers,
    })).json();
    assert.equal(resumed.resumed, true);
    assert.equal(seenResume.at(-1), "acp-chat-1");

    await fetch(`${bridge.url}/sessions/${encodeURIComponent(opened.sessionId)}`, { method: "DELETE", headers });
    const resumedCount = seenResume.length;
    const promptedAgain = await (await fetch(`${bridge.url}/sessions/${encodeURIComponent(opened.sessionId)}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ text: "again" }),
    })).json();
    assert.equal(promptedAgain.text, "echo:again");
    assert.equal(seenResume.length, resumedCount + 1);
    assert.equal(seenResume.at(-1), "acp-chat-1");
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("chat events keep order, tool payloads, cancelled turns and forget cleanup", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codebuddy-service-events-"));
  const configFile = path.join(dir, "codebuddy.json");
  fs.writeFileSync(configFile, JSON.stringify({ host: "127.0.0.1", port: 0, instances: [] }));
  const db = fakeDb();
  const worker = { id: "codebuddy", command: "codebuddy", args: [] };
  const openWorkerSession = fakeWorkerSessions(() => ({})).openWorkerSession;
  const openChatSession = async ({ cwd, onUpdate }) => ({
    sessionId: "acp-chat-1",
    cwd,
    resumed: false,
    prompt: (text, { signal } = {}) => {
      if (text === "cancelled") {
        onUpdate?.({ kind: "text", text: "part" });
        return new Promise((resolve) => {
          const done = () => resolve({ stopReason: "cancelled", text: "part" });
          if (signal?.aborted) done();
          else signal?.addEventListener("abort", done, { once: true });
        });
      }
      onUpdate?.({ kind: "reasoning", text: "plan" });
      onUpdate?.({ kind: "text", text: "checking" });
      onUpdate?.({ kind: "tool_call", toolCallId: "c1", name: "read", status: "pending", input: { path: "a.txt" }, result: null });
      onUpdate?.({ kind: "tool_call", toolCallId: "c1", name: "", status: "completed", input: null, result: "hello\nworld" });
      onUpdate?.({ kind: "text", text: "done" });
      return { stopReason: "end_turn", text: "checkingdone" };
    },
    close: async () => {},
  });
  const bridge = await startWorkerBridge({
    instanceId: "codebuddy-events",
    worker,
    token: "bridge-token",
    configFile,
    historyFile: path.join(dir, "history.db"),
    deps: { ...bridgeDeps(db, openWorkerSession, openChatSession) },
  });
  try {
    await fetch(`${bridge.url}/instances`, {
      method: "POST", headers, body: JSON.stringify({ workspace_id: 1, workspace: dir, name: "work #1" }),
    });
    const opened = await (await fetch(`${bridge.url}/sessions`, {
      method: "POST", headers, body: JSON.stringify({ workspace_id: 1, instance: 1 }),
    })).json();
    const sid = encodeURIComponent(opened.sessionId);

    const subRes = await fetch(`${bridge.url}/assignments/subscribe?since=0`, { headers });
    const framesPromise = readFrames(subRes, 8);
    const answer = await (await fetch(`${bridge.url}/sessions/${sid}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ text: "hello" }),
    })).json();
    assert.equal(answer.text, "checkingdone");
    const frames = await framesPromise;
    assert.deepEqual(
      frames.map((f) => (f.type === "chat" ? `chat:${f.update.kind}:${f.update.seq}` : f.type)),
      ["snapshot", "chat:user:1", "chat:reasoning:2", "chat:text:3", "chat:tool_call:4", "chat:tool_call:5", "chat:text:6", "chat_end"],
    );
    assert.equal(frames.at(-1).seq, 7);
    assert.equal(frames.at(-1).stopReason, "end_turn");

    let events = await (await fetch(`${bridge.url}/sessions/${sid}/events`, { headers })).json();
    assert.deepEqual(events.map((e) => e.kind), ["user", "reasoning", "text", "tool_call", "tool_call", "text", "turn_end"]);
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(events[3].name, "read");
    assert.equal(events[3].input.preview, '{ "path": "a.txt" }');
    assert.ok(events[3].input.size > 0);
    assert.equal(events[3].result, null);
    assert.equal(events[4].name, "read");
    assert.equal(events[4].result.preview, "hello world");
    assert.equal(events[6].stopReason, "end_turn");
    assert.equal(JSON.stringify(events).includes('"path":"a.txt"'), false);

    const inputPayload = await (await fetch(`${bridge.url}/sessions/${sid}/events/4/payload`, { headers })).json();
    assert.deepEqual(inputPayload, { input: '{\n  "path": "a.txt"\n}' });
    const resultPayload = await (await fetch(`${bridge.url}/sessions/${sid}/events/5/payload`, { headers })).json();
    assert.deepEqual(resultPayload, { result: "hello\nworld" });
    const missingPayload = await fetch(`${bridge.url}/sessions/${sid}/events/6/payload`, { headers });
    assert.equal(missingPayload.status, 404);

    const tail = await (await fetch(`${bridge.url}/sessions/${sid}/events?since=4`, { headers })).json();
    assert.deepEqual(tail.map((e) => e.seq), [5, 6, 7]);

    const cancelledPromise = fetch(`${bridge.url}/sessions/${sid}/prompt`, {
      method: "POST", headers, body: JSON.stringify({ text: "cancelled" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fetch(`${bridge.url}/sessions/${sid}/cancel`, { method: "POST", headers });
    const cancelled = await (await cancelledPromise).json();
    assert.equal(cancelled.stopReason, "cancelled");
    assert.equal(cancelled.text, "part");
    const afterCancel = await (await fetch(`${bridge.url}/sessions/${sid}/events?since=7`, { headers })).json();
    assert.deepEqual(afterCancel.map((e) => [e.kind, e.seq]), [["user", 8], ["text", 9], ["turn_end", 10]]);
    assert.equal(afterCancel.at(-1).stopReason, "cancelled");

    await fetch(`${bridge.url}/sessions/${sid}?forget=1`, { method: "DELETE", headers });
    events = await (await fetch(`${bridge.url}/sessions/${sid}/events`, { headers })).json();
    assert.deepEqual(events, []);
    const forgotten = await fetch(`${bridge.url}/sessions/${sid}/events/4/payload`, { headers });
    assert.equal(forgotten.status, 404);
  } finally {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
