"use strict";

"use strict";

// CodeBuddy service runtime. One process owns the CodeBuddy worker (over ACP),
// its report history, the worker instance list and an HTTP/SSE surface that
// consumers (the agent core router, or any other client) subscribe to. It does
// not import agent core: the consumer never spawns CodeBuddy itself.

import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { timingSafeEqual, createHmac } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";

import { acquireLock as acquireServiceLock, releaseLock as releaseServiceLock } from "./lock.js";
import { ensureToken as ensureServiceToken } from "./token.js";
import { createSqliteAdapter } from "./sqlite.js";
import { DATA_DIR, CONFIG_FILE, PROJECT_ROOT } from "./paths.js";
import * as config from "./config.js";
import { finalReport } from "./final-report.js";
import { openAcpSession } from "./acp-session.js";
import { checkinAuto, checkinStatus, quotaStatus, readSavedCheckin, readSavedQuota } from "./checkin.js";
import { projectUpdate } from "./progress.js";

const WEB_ROOT = path.join(PROJECT_ROOT, "web");
const SESSION_COOKIE = "codebuddy_session";
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sameSecret(a, b) {
  if (typeof a !== "string" || !b) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    try { out[name] = decodeURIComponent(part.slice(index + 1).trim()); } catch (_) { /* ignore */ }
  }
  return out;
}

function signPayload(payload, secret) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function createSessionValue(secret) {
  const exp = Date.now() + SESSION_MAX_AGE_SECONDS * 1000;
  const payload = `v1.${exp}`;
  return `${payload}.${signPayload(payload, secret)}`;
}

function verifySessionValue(value, secret) {
  if (typeof value !== "string" || !secret) return false;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  return sameSecret(parts[2], signPayload(`v1.${parts[1]}`, secret));
}

function sessionCookie(value, maxAge = SESSION_MAX_AGE_SECONDS) {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function resolveStaticFile(root, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch (_) { return null; }
  if (decoded.includes("\0")) return null;
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  try {
    const realBase = fs.realpathSync(base);
    const realTarget = fs.realpathSync(target);
    if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) return null;
    return fs.statSync(realTarget).isFile() ? realTarget : null;
  } catch (_) {
    return null;
  }
}

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 8;

const SYSMGR_URL = (process.env.SYSMGR_URL || "http://127.0.0.1:5180").replace(/\/$/, "");
const SYSMGR_METHODS = new Set(["GET", "POST", "DELETE"]);
const SYSMGR_TIMEOUT_MS = 600_000;

/** 把 /api/sysmgr/<rest> 转发到本机 sysmgr 的 /api/<rest>（调用方已通过本服务鉴权）。 */
async function proxySysmgr(req, res, route, search) {
  const method = (req.method || "GET").toUpperCase();
  if (!SYSMGR_METHODS.has(method)) {
    json(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  const rest = route.slice("/api/sysmgr".length);
  if (!rest.startsWith("/") || rest.includes("..")) {
    json(res, 400, { ok: false, error: "bad sysmgr path" });
    return;
  }
  let body;
  if (method === "POST") {
    body = await readBody(req, () => json(res, 413, { ok: false, error: "body too large" }));
    if (body === null || res.writableEnded) return;
  }
  // sysmgr 启用 Web 令牌鉴权时，代理侧带上本机令牌（与 sysmgr 同用户可读）
  let sysmgrToken = String(process.env.SYSMGR_TOKEN || "").trim();
  if (!sysmgrToken) {
    const tokenFile = process.env.SYSMGR_AUTH_TOKEN_FILE
      || path.join(os.homedir(), ".local", "share", "sysmgr", "web-token");
    try { sysmgrToken = fs.readFileSync(tokenFile, "utf8").trim(); } catch (_) { sysmgrToken = ""; }
  }
  try {
    const upstream = await fetch(`${SYSMGR_URL}/api${rest}${search || ""}`, {
      method,
      headers: {
        accept: "application/json",
        ...(sysmgrToken ? { authorization: `Bearer ${sysmgrToken}` } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      body: method === "POST" ? body || "{}" : undefined,
      signal: AbortSignal.timeout(SYSMGR_TIMEOUT_MS),
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(text);
  } catch (err) {
    json(res, 502, { ok: false, error: `sysmgr unavailable: ${(err && err.message) || err}` });
  }
}

function readBody(req, onTooLarge) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        onTooLarge();
        resolve(null);
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", () => resolve(null));
  });
}

function writeFrame(res, frame) {
  if (res.destroyed || res.writableEnded) return false;
  try {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
    return true;
  } catch (_) {
    return false;
  }
}

function defaultHistoryFile(instanceId) {
  return path.join(DATA_DIR, `reports-${instanceId}.db`);
}

let cachedCliVersion = null;
function codebuddyVersion() {
  if (cachedCliVersion != null) return cachedCliVersion;
  try {
    cachedCliVersion = execFileSync("codebuddy", ["--version"], { encoding: "utf8", timeout: 8000 }).trim();
  } catch (err) {
    cachedCliVersion = `unavailable (${(err && err.message) || err})`;
  }
  return cachedCliVersion;
}

function loginState() {
  const file = path.join(os.homedir(), ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info");
  return { present: fs.existsSync(file), file };
}

// Tell systemd the HTTP surface is live. Outside systemd there is no
// NOTIFY_SOCKET, so this is a no-op and the bridge still runs standalone.
function notifyReady() {
  if (!process.env.NOTIFY_SOCKET) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn("systemd-notify", ["--ready"], { stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}

/**
 * Start one worker bridge for one worker type. Workspace instances are
 * resolved per assignment through deps.resolveInstance.
 *
 * @param {Object} options
 * @param {string} options.instanceId  unique id for lock/token/history
 * @param {Object} options.worker      { id, type, command, args, env }
 * @param {number} [options.port]      0 = ephemeral
 * @param {string} [options.host]
 * @param {string} [options.token]     shared bearer token; auto-created if omitted
 * @param {string} [options.historyFile]
 * @param {number} [options.sessionIdleMs]  close idle ACP sessions after this
 * @param {number} [options.maxSessions]    cap live ACP sessions per bridge
 * @param {Function} [options.log]
 * @param {Object} [options.deps]      injectable for tests
 */
function resolvePayloadCwd(value) {
  const raw = typeof value === "string"
    ? value
    : (value && typeof value === "object" && typeof value.path === "string" ? value.path : "");
  return raw.trim() ? path.resolve(raw) : process.cwd();
}

export async function startWorkerBridge({
  instanceId,
  worker,
  port = 0,
  host = "127.0.0.1",
  token = null,
  historyFile = null,
  sessionIdleMs = DEFAULT_SESSION_IDLE_MS,
  maxSessions = DEFAULT_MAX_SESSIONS,
  configFile = CONFIG_FILE,
  log = () => {},
  deps = {},
} = {}) {
  const id = String(instanceId || "");
  if (!id) throw new TypeError("startWorkerBridge needs an instanceId");
  if (!worker || typeof worker.command !== "string") {
    throw new TypeError("startWorkerBridge needs a worker with a command");
  }
  if (host !== "127.0.0.1" && host !== "0.0.0.0") {
    throw new TypeError(`bridge host must be 127.0.0.1 or 0.0.0.0, got "${host}"`);
  }

  const dataDir = DATA_DIR;
  const acquireLock = deps.acquireLock || acquireServiceLock;
  const releaseLock = deps.releaseLock || releaseServiceLock;
  const ensureToken = deps.ensureToken || ensureServiceToken;
  const createSqlite = deps.createSqlite || createSqliteAdapter;
  const startSession = deps.openWorkerSession || openAcpSession;
  if (typeof startSession !== "function") {
    throw new TypeError("startWorkerBridge requires deps.openWorkerSession");
  }

  const lock = acquireLock(id, { dir: dataDir });
  if (!lock.ok) {
    throw new Error(`worker bridge "${id}" is already running (pid ${lock.pid}); stop it or remove ${lock.file}`);
  }
  const dropLock = () => releaseLock(lock.file);
  const serviceToken = token || ensureToken({ dir: dataDir });

  let db = null;
  let httpServer = null;
  let stopped = false;
  const subscribers = new Set();
  const active = new Map(); // assignmentId -> { controller, promise }
  const assignmentProgress = new Map(); // assignmentId -> compact live progress snapshot
  const chatSessions = new Map(); // sessionId -> handle from openChatSession
  const chatPromptAborts = new Map(); // sessionId -> AbortController of the running prompt
  const sessions = new Map(); // sessionKey -> persistent ACP session
  const creatingSessions = new Map(); // sessionKey -> Promise<session>
  const settled = new Set();
  const openChat = deps.openChatSession;
  const resolveInstance = deps.resolveInstance
    || ((key) => config.findInstance(key, configFile));
  const createInstance = deps.createInstance
    || ((spec) => config.createInstance(spec, configFile));
  const deleteInstance = deps.deleteInstance
    || ((spec) => config.deleteInstance(spec, configFile));
  const listInstances = deps.listInstances
    || (() => config.listInstances(configFile));
  const sendReady = deps.notifyReady || notifyReady;
  let sweepTimer = null;

  const closeSession = async (entry) => {
    if (!entry || entry.closed) return;
    entry.closed = true;
    sessions.delete(entry.key);
    try { await entry.handle.close(); } catch (_) {}
  };

  const closeAllSessions = async () => {
    // A session may still be in initialize/newSession when shutdown starts.
    // Wait for those factories so their handles are in `sessions` before close.
    await Promise.allSettled([...creatingSessions.values()]);
    const all = [...sessions.values()];
    await Promise.all(all.map((entry) => closeSession(entry)));
    creatingSessions.clear();
  };

  const closeSessionByKey = async (sessionKey) => {
    const key = String(sessionKey || "");
    if (!key) return false;
    const entry = sessions.get(key);
    if (!entry) return false;
    await closeSession(entry);
    return true;
  };

  const evictIdleSessions = async () => {
    const now = Date.now();
    for (const entry of [...sessions.values()]) {
      if (entry.busy === 0 && sessionIdleMs > 0 && now - entry.lastUsedAt >= sessionIdleMs) {
        await closeSession(entry);
      }
    }
    if (maxSessions > 0 && sessions.size >= maxSessions) {
      const idle = [...sessions.values()]
        .filter((entry) => entry.busy === 0)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      for (const entry of idle) {
        if (sessions.size < maxSessions) break;
        await closeSession(entry);
      }
    }
  };

  const acquireSession = async (sessionKey, cwd, resumeSessionId = null, sessionWorker = worker) => {
    const key = String(sessionKey);
    const existing = sessions.get(key);
    if (existing) {
      if (existing.cwd !== cwd) {
        throw new Error(`session "${key}" is bound to cwd "${existing.cwd}", not "${cwd}"`);
      }
      existing.lastUsedAt = Date.now();
      existing.reused = true;
      return existing;
    }
    if (creatingSessions.has(key)) return creatingSessions.get(key);

    const creating = (async () => {
      await evictIdleSessions();
      const entry = {
        key,
        cwd,
        workerId: sessionWorker.id,
        handle: null,
        currentAssignmentId: null,
        tail: Promise.resolve(),
        busy: 0,
        lastUsedAt: Date.now(),
        closed: false,
        reused: false,
      };
      const handle = await startSession({
        worker: sessionWorker,
        cwd,
        resumeSessionId: resumeSessionId || null,
        onUpdate: (update) => {
          try {
            const fact = projectUpdate(update);
            if (fact) noteProgressFact(entry, fact);
          } catch (_) { /* progress is best-effort */ }
        },
        logger: { info: () => {}, warn: (...parts) => log(...parts) },
      });
      entry.handle = handle;
      sessions.set(key, entry);
      return entry;
    })();
    creatingSessions.set(key, creating);
    try {
      return await creating;
    } finally {
      creatingSessions.delete(key);
    }
  };

  const runOnSession = (entry, job) => {
    const run = entry.tail.catch(() => {}).then(async () => {
      if (entry.closed) throw new Error(`session "${entry.key}" is closed`);
      entry.busy += 1;
      entry.lastUsedAt = Date.now();
      try {
        return await job();
      } finally {
        entry.busy -= 1;
        entry.lastUsedAt = Date.now();
      }
    });
    entry.tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const cleanup = async () => {
    if (stopped) return;
    stopped = true;
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    for (const handle of chatSessions.values()) {
      try { await handle.close(); } catch (_) {}
    }
    chatSessions.clear();
    await closeAllSessions();
    for (const entry of active.values()) entry.controller.abort();
    await Promise.all([...active.values()].map((entry) => entry.promise && entry.promise.catch(() => {})));
    active.clear();
    for (const sub of subscribers) {
      try { sub.res.end(); } catch (_) {}
    }
    subscribers.clear();
    if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
    if (db && typeof db.close === "function") db.close();
    dropLock();
  };

  try {
    const historyPath = historyFile || defaultHistoryFile(id);
    const payloadDir = path.join(path.dirname(historyPath), "chat-payloads");
    fs.mkdirSync(path.dirname(historyPath), { recursive: true });
    db = await createSqlite({ file: historyPath });
    db.run(
      `CREATE TABLE IF NOT EXISTS worker_reports (
        seq integer PRIMARY KEY AUTOINCREMENT,
        assignment_id text NOT NULL,
        status text NOT NULL,
        summary text NOT NULL,
        acp_session_id text,
        session_key text,
        resumed integer NOT NULL DEFAULT 0,
        session_replaced integer NOT NULL DEFAULT 0,
        created_at text NOT NULL
      )`,
    );
    db.run(
      `CREATE TABLE IF NOT EXISTS chat_sessions (
        id text PRIMARY KEY,
        workspace_id integer,
        instance integer,
        cwd text,
        acp_session_id text,
        title text NOT NULL DEFAULT '',
        created_at text NOT NULL,
        updated_at text NOT NULL
      )`,
    );
    db.run(
      `CREATE TABLE IF NOT EXISTS chat_messages (
        id integer PRIMARY KEY AUTOINCREMENT,
        session_id text NOT NULL,
        role text NOT NULL,
        content text NOT NULL,
        created_at text NOT NULL
      )`,
    );
    db.run(
      `CREATE TABLE IF NOT EXISTS chat_events (
        session_id text NOT NULL,
        seq integer NOT NULL,
        turn integer NOT NULL,
        kind text NOT NULL,
        payload text NOT NULL,
        created_at text NOT NULL,
        PRIMARY KEY (session_id, seq)
      )`,
    );

    if (sessionIdleMs > 0) {
      sweepTimer = setInterval(() => {
        evictIdleSessions().catch((err) => log(`[${id}] session sweep failed: ${(err && err.message) || err}`));
      }, Math.min(sessionIdleMs, 60 * 1000));
      if (typeof sweepTimer.unref === "function") sweepTimer.unref();
    }

    const publish = (frame) => {
      let sent = 0;
      for (const sub of subscribers) if (writeFrame(sub.res, frame)) sent += 1;
      return sent;
    };

    const noteProgressFact = (entry, fact) => {
      const aid = entry && entry.currentAssignmentId;
      if (!aid) return;
      const prog = assignmentProgress.get(aid);
      if (!prog) return;
      const nowIso = new Date().toISOString();
      prog.updatedAt = nowIso;
      if (fact.kind === "text") {
        prog.text = String((prog.text || "") + String(fact.text || "")).slice(-4000);
        prog.lastKind = "text";
      } else if (fact.kind === "reasoning") {
        prog.reasoning = String(fact.text || "").slice(-1000);
        prog.lastKind = "reasoning";
      } else if (fact.kind === "tool_call") {
        const name = String(fact.name || "");
        const status = String(fact.status || "in_progress");
        prog.lastTool = { name, status };
        const prev = prog.tools && prog.tools[prog.tools.length - 1];
        if (prev && prev.name === name && prev.status !== "completed" && prev.status !== "failed") prev.status = status;
        else prog.tools = (prog.tools || []).concat([{ name, status }]).slice(-20);
        prog.lastKind = "tool";
      }
    };

    const recordReport = (assignmentId, report, meta = {}) => {
      const key = String(assignmentId || "");
      if (!key || settled.has(key)) return { ok: false, duplicate: true };
      settled.add(key);
      const createdAt = new Date().toISOString();
      const acpSessionId = meta.acpSessionId || null;
      const sessionKey = meta.sessionKey || null;
      const resumed = meta.resumed === true;
      const sessionReplaced = meta.sessionReplaced === true;
      const info = db.run(
        `INSERT INTO worker_reports
         (assignment_id, status, summary, acp_session_id, session_key, resumed, session_replaced, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          key,
          String(report.status || "failed"),
          String(report.summary || ""),
          acpSessionId,
          sessionKey,
          resumed ? 1 : 0,
          sessionReplaced ? 1 : 0,
          createdAt,
        ],
      );
      const seq = Number(info.lastInsertRowid || 0);
      const prog = assignmentProgress.get(key);
      if (prog) {
        prog.state = String(report.status || "") === "ready" ? "done" : "failed";
        prog.finishedAt = createdAt;
        prog.updatedAt = createdAt;
        if (acpSessionId) prog.acpSessionId = acpSessionId;
      }
      publish({
        type: "report",
        assignmentId: key,
        seq,
        report: { ...report, acpSessionId, sessionKey, resumed, sessionReplaced, createdAt },
      });
      return { ok: true, seq };
    };

    const recordChatMessage = (sessionId, role, content) => {
      const nowIso = new Date().toISOString();
      db.run("INSERT INTO chat_messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)",
        [sessionId, role, String(content || ""), nowIso]);
      db.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", [nowIso, sessionId]);
    };

    const CHAT_PREVIEW_CHARS = 160;
    const chatEventMeta = new Map(); // sessionId -> { nextSeq, turn, toolNames }

    const chatPayloadText = (value) => {
      if (value === undefined || value === null) return null;
      let text;
      if (typeof value === "string") text = value;
      else {
        try { text = JSON.stringify(value, null, 2); } catch (_) { text = String(value); }
      }
      return text && text.length ? text : null;
    };

    const chatResultText = (value) => {
      let unwrapped = value;
      if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
        const keys = Object.keys(unwrapped);
        if (typeof unwrapped.text === "string" && (unwrapped.type === "text" || keys.length <= 2)) unwrapped = unwrapped.text;
        else if (typeof unwrapped.output === "string" && keys.length <= 2) unwrapped = unwrapped.output;
      }
      return chatPayloadText(unwrapped);
    };

    const chatPayloadSummary = (text) => {
      if (!text) return null;
      const compact = text.replace(/\s+/g, " ").trim();
      const preview = compact.length > CHAT_PREVIEW_CHARS
        ? compact.slice(0, CHAT_PREVIEW_CHARS) + "…"
        : compact;
      return { preview, size: Buffer.byteLength(text) };
    };

    const chatEventState = (sessionId) => {
      let meta = chatEventMeta.get(sessionId);
      if (!meta) {
        const row = (db.all(
          "SELECT COALESCE(MAX(seq), 0) AS max_seq, COALESCE(MAX(turn), 0) AS max_turn FROM chat_events WHERE session_id = ?",
          [sessionId],
        ) || [])[0] || {};
        meta = {
          nextSeq: Number(row.max_seq || 0) + 1,
          turn: Number(row.max_turn || 0),
          toolNames: new Map(),
        };
        chatEventMeta.set(sessionId, meta);
      }
      return meta;
    };

    const chatPayloadPath = (sessionId, seq) => path.join(payloadDir, String(sessionId), `${seq}.json`);

    const appendChatEvent = (sessionId, kind, fields, { publishFrame = true } = {}) => {
      const meta = chatEventState(sessionId);
      const seq = meta.nextSeq++;
      const turn = Math.max(1, meta.turn);
      const event = { seq, turn, kind, ...fields };
      const nowIso = new Date().toISOString();
      db.run(
        "INSERT INTO chat_events (session_id, seq, turn, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        [sessionId, seq, turn, kind, JSON.stringify(event), nowIso],
      );
      db.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", [nowIso, sessionId]);
      if (publishFrame) publish({ type: "chat", sessionId, update: event });
      return event;
    };

    const writeChatToolPayload = (sessionId, seq, inputText, resultText) => {
      const payload = {};
      if (inputText != null) payload.input = inputText;
      if (resultText != null) payload.result = resultText;
      if (!Object.keys(payload).length) return false;
      const file = chatPayloadPath(sessionId, seq);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(payload), "utf8");
      return true;
    };

    const recordChatFact = (sessionId, fact) => {
      if (!fact) return null;
      const meta = chatEventState(sessionId);
      if (fact.kind === "text" || fact.kind === "reasoning") {
        const text = String(fact.text || "");
        if (!text) return null;
        return appendChatEvent(sessionId, fact.kind, { text });
      }
      if (fact.kind === "tool_call") {
        const toolCallId = String(fact.toolCallId || "");
        let name = String(fact.name || "");
        if (!name && toolCallId) name = meta.toolNames.get(toolCallId) || "";
        if (name && toolCallId) meta.toolNames.set(toolCallId, name);
        const inputText = chatPayloadText(fact.input);
        const resultText = chatResultText(fact.result);
        writeChatToolPayload(sessionId, meta.nextSeq, inputText, resultText);
        return appendChatEvent(sessionId, "tool_call", {
          toolCallId,
          name,
          status: String(fact.status || "in_progress"),
          input: chatPayloadSummary(inputText),
          result: chatPayloadSummary(resultText),
        });
      }
      return null;
    };

    const beginChatTurn = (sessionId, text) => {
      const meta = chatEventState(sessionId);
      meta.turn += 1;
      return appendChatEvent(sessionId, "user", { text: String(text || "") });
    };

    const finishChatTurn = (sessionId, stopReason, extra = {}) => {
      const event = appendChatEvent(
        sessionId,
        "turn_end",
        { stopReason: String(stopReason || "completed"), ...extra },
        { publishFrame: false },
      );
      publish({ type: "chat_end", sessionId, seq: event.seq, turn: event.turn, stopReason: event.stopReason });
      return event;
    };

    // Re-open a stored chat session on the CodeBuddy side only when it is
    // actually needed (a new prompt or an explicit resume), not for viewing.
    const reopenChatSession = async (sessionId) => {
      const rows = db.all(
        "SELECT id, workspace_id, instance, cwd, acp_session_id FROM chat_sessions WHERE id = ?",
        [sessionId],
      );
      if (!rows.length) return null;
      const existing = chatSessions.get(sessionId);
      if (existing) return existing;
      const row = rows[0];
      const instanceWorker = row.workspace_id != null && row.instance != null
        ? resolveInstance({ workspace_id: row.workspace_id, instance: row.instance })
        : null;
      if (!instanceWorker) throw new Error("unknown worker instance");
      const cwd = resolvePayloadCwd(row.cwd || instanceWorker.workspace);
      const handle = await openChat({
        worker: instanceWorker,
        cwd,
        resumeSessionId: row.acp_session_id || null,
        onUpdate: (fact) => { recordChatFact(sessionId, fact); },
        logger: { info: () => {}, warn: (...parts) => log(...parts) },
      });
      chatSessions.set(sessionId, handle);
      if (handle.sessionId) {
        db.run(
          "UPDATE chat_sessions SET acp_session_id = ?, updated_at = ? WHERE id = ?",
          [handle.sessionId, new Date().toISOString(), sessionId],
        );
      }
      return handle;
    };

    const chatSessionList = () => {
      const rows = db.all(
        "SELECT id, workspace_id, instance, cwd, acp_session_id, title, created_at, updated_at FROM chat_sessions ORDER BY updated_at DESC LIMIT 50",
      );
      let instances = [];
      try { instances = listInstances(); } catch (_) { instances = []; }
      const byKey = new Map(instances.map((w) => [`${w.workspace_id}:${w.instance}`, w]));
      return rows.map((row) => {
        const worker = byKey.get(`${row.workspace_id}:${row.instance}`);
        return {
          sessionId: row.id,
          workspace_id: row.workspace_id,
          instance: row.instance,
          instanceName: worker ? worker.name : `${row.workspace_id}:${row.instance}`,
          cwd: row.cwd || "",
          title: row.title || "",
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          active: chatSessions.has(row.id),
        };
      });
    };

    const launch = async (payload) => {
      const assignmentId = String(payload.assignmentId || "");
      if (!assignmentId) return { ok: false, error: "assignmentId is required" };
      if (active.has(assignmentId)) return { ok: false, error: "assignment already running", duplicate: true };
      const controller = new AbortController();
      let instanceWorker = worker;
      if (payload.workspace_id != null || payload.instance != null) {
        instanceWorker = resolveInstance({ workspace_id: payload.workspace_id, instance: payload.instance });
        if (!instanceWorker) return { ok: false, error: "unknown worker instance" };
      }
      const cwd = resolvePayloadCwd(payload.cwd || instanceWorker.workspace);
      const sessionKey = String(payload.sessionKey || `assignment:${assignmentId}`);
      const ephemeral = !payload.sessionKey;
      const resumeSessionId = payload.resumeSessionId ? String(payload.resumeSessionId) : null;
      let entry = null;
      const sessionMeta = () => {
        if (!entry) return { resumed: false, sessionReplaced: Boolean(resumeSessionId) };
        const resumed = entry.reused || entry.handle.resumed === true;
        return {
          resumed,
          sessionReplaced: Boolean(resumeSessionId) && !resumed,
        };
      };
      const progress = {
        assignmentId,
        state: "running",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        acpSessionId: null,
        text: "",
        tools: [],
        lastTool: null,
        lastKind: "",
      };
      assignmentProgress.set(assignmentId, progress);
      if (assignmentProgress.size > 200) {
        const oldest = assignmentProgress.keys().next().value;
        if (oldest && oldest !== assignmentId) assignmentProgress.delete(oldest);
      }
      const promise = Promise.resolve()
        .then(async () => {
          entry = await acquireSession(sessionKey, cwd, resumeSessionId, instanceWorker);
          return runOnSession(entry, async () => {
            if (controller.signal.aborted) throw new Error("assignment cancelled");
            entry.currentAssignmentId = assignmentId;
            if (entry.handle && entry.handle.sessionId) progress.acpSessionId = entry.handle.sessionId;
            try {
              return await entry.handle.prompt(String(payload.prompt || ""), { signal: controller.signal });
            } finally {
              entry.currentAssignmentId = null;
            }
          });
        })
        .then((result) => {
          if (!settled.has(assignmentId)) {
            recordReport(assignmentId, finalReport(result, null), {
              acpSessionId: result.acpSessionId || (entry && entry.handle.sessionId),
              sessionKey,
              ...sessionMeta(),
            });
          }
        })
        .catch(async (err) => {
          const prog = assignmentProgress.get(assignmentId);
          if (prog) {
            prog.state = controller.signal.aborted ? "cancelled" : "failed";
            prog.error = String((err && err.message) || err);
            prog.updatedAt = new Date().toISOString();
          }
          if (entry && typeof entry.handle.isHealthy === "function" && !entry.handle.isHealthy()) {
            await closeSession(entry);
          }
          if (!settled.has(assignmentId)) {
            recordReport(assignmentId, finalReport(null, err), {
              acpSessionId: entry && entry.handle.sessionId,
              sessionKey,
              ...sessionMeta(),
            });
          }
        })
        .finally(async () => {
          active.delete(assignmentId);
          if (ephemeral && entry) await closeSession(entry);
        });
      active.set(assignmentId, { controller, promise, sessionKey, ephemeral, workerId: instanceWorker.id });
      return { ok: true, accepted: true, assignmentId, sessionKey };
    };

    const authorized = (req) => {
      const header = String(req.headers.authorization || "");
      const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
      if (bearer === serviceToken) return true;
      const cookies = parseCookies(req.headers.cookie);
      return verifySessionValue(cookies[SESSION_COOKIE], serviceToken);
    };

    const sameOrigin = (req) => {
      const origin = req.headers.origin;
      if (!origin) return true;
      if (String(req.headers.authorization || "").startsWith("Bearer ")) return true;
      try {
        return new URL(origin).host === String(req.headers.host || "");
      } catch (_) {
        return false;
      }
    };

    const reject = (res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
    };

    const json = (res, status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    const subscribe = async (req, res, since) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const sub = { res };
      subscribers.add(sub);
      const remove = () => { subscribers.delete(sub); };
      req.on("close", remove);
      res.on("close", remove);
      res.on("error", remove);
      writeFrame(res, { type: "snapshot", stream: "reports", instanceId: id });
      if (Number.isFinite(since)) {
        try {
          const rows = db.all(
            `SELECT seq, assignment_id, status, summary, acp_session_id, session_key,
                    resumed, session_replaced, created_at
             FROM worker_reports WHERE seq > ? ORDER BY seq`,
            [since],
          );
          for (const row of rows) {
            writeFrame(res, {
              type: "report",
              assignmentId: row.assignment_id,
              seq: row.seq,
              report: {
                status: row.status,
                summary: row.summary,
                acpSessionId: row.acp_session_id || null,
                sessionKey: row.session_key || null,
                resumed: Boolean(row.resumed),
                sessionReplaced: Boolean(row.session_replaced),
                createdAt: row.created_at,
              },
            });
          }
        } catch (err) {
          log(`[${id}] report replay failed: ${(err && err.message) || err}`);
        }
      }
    };

    httpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${host}`);
      const route = url.pathname;
      if (route === "/health" && req.method === "GET") {
        json(res, 200, {
          ok: true,
          instanceId: id,
          workerId: worker.id,
          features: ["instances", "assignments", "reports", "chat", "sessions"],
          running: active.size,
          chatSessions: chatSessions.size,
          sessions: sessions.size,
        });
        return;
      }
      if (route === "/api/auth" && req.method === "GET") {
        const cookies = parseCookies(req.headers.cookie);
        json(res, 200, { authenticated: verifySessionValue(cookies[SESSION_COOKIE], serviceToken) });
        return;
      }
      if (route === "/api/login" && req.method === "POST") {
        readBody(req, () => json(res, 413, { ok: false, error: "body too large" })).then(async (body) => {
          let payload;
          try { payload = JSON.parse(body || "{}"); } catch (_) { json(res, 400, { ok: false, error: "invalid json" }); return; }
          if (!sameSecret(String(payload.token || ""), serviceToken)) {
            json(res, 401, { ok: false, error: "invalid token" });
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": sessionCookie(createSessionValue(serviceToken)) });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (route === "/api/logout" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": sessionCookie("", 0) });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && !route.startsWith("/api/") && route !== "/health") {
        const file = resolveStaticFile(WEB_ROOT, route);
        if (file) {
          const ext = path.extname(file);
          res.writeHead(200, {
            "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream",
            "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=300",
          });
          fs.createReadStream(file).pipe(res);
          return;
        }
      }
      if (!authorized(req)) { reject(res); return; }
      if (!sameOrigin(req)) { json(res, 403, { ok: false, error: "origin not allowed" }); return; }

      // 同机 sysmgr 的受控代理：复用本服务已有的登录态/bearer 鉴权，
      // 让手机通过已连接的 CodeBuddy 通道查看提议与转交设备签名决定。
      if (route.startsWith("/api/sysmgr/")) {
        await proxySysmgr(req, res, route, url.search);
        return;
      }
      if (route === "/api/status" && req.method === "GET") {
        const login = loginState();
        json(res, 200, {
          ok: true,
          cliVersion: codebuddyVersion(),
          login,
          instances: listInstances().length,
          running: active.size,
          chatSessions: chatSessions.size,
          sessions: sessions.size,
          checkin: readSavedCheckin(),
          quota: readSavedQuota(),
        });
        return;
      }
      if (route === "/api/quota" && req.method === "GET") {
        try {
          json(res, 200, await quotaStatus());
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (route === "/api/checkin" && req.method === "GET") {
        try {
          json(res, 200, await checkinStatus());
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (route === "/api/checkin" && req.method === "POST") {
        try {
          json(res, 200, await checkinAuto());
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (route === "/api/reports" && req.method === "GET") {
        const rawLimit = Number(url.searchParams.get("limit") || 100);
        const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 100;
        try {
          const rows = db.all(
            `SELECT seq, assignment_id, status, summary, acp_session_id, session_key,
                    resumed, session_replaced, created_at
             FROM worker_reports ORDER BY seq DESC LIMIT ?`,
            [limit],
          );
          json(res, 200, rows.map((row) => ({
            seq: row.seq,
            assignmentId: row.assignment_id,
            status: row.status,
            summary: row.summary,
            acpSessionId: row.acp_session_id || null,
            sessionKey: row.session_key || null,
            resumed: Boolean(row.resumed),
            sessionReplaced: Boolean(row.session_replaced),
            createdAt: row.created_at,
          })));
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (route === "/instances" && req.method === "GET") {
        try {
          json(res, 200, listInstances());
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (route === "/instances" && req.method === "POST") {
        readBody(req, () => json(res, 413, { ok: false, error: "body too large" })).then(async (body) => {
          if (body == null) return;
          let payload;
          try { payload = JSON.parse(body); } catch (_) { json(res, 400, { ok: false, error: "invalid json" }); return; }
          try {
            const instance = createInstance({
              workspace_id: payload.workspace_id,
              workspace: payload.workspace,
              name: payload.name,
              description: payload.description,
            });
            json(res, 201, instance);
          } catch (err) {
            json(res, 400, { ok: false, error: (err && err.message) || String(err) });
          }
        });
        return;
      }
      const instanceDelete = route.match(/^\/instances\/(\d+)\/(\d+)$/);
      if (instanceDelete && req.method === "DELETE") {
        const workspaceId = Number(instanceDelete[1]);
        const instance = Number(instanceDelete[2]);
        const workerId = `codebuddy:${workspaceId}:${instance}`;
        const busyAssignment = [...active.values()].some((entry) => entry.workerId === workerId)
          || [...sessions.values()].some((entry) => entry.workerId === workerId);
        if (busyAssignment) { json(res, 409, { ok: false, error: "instance has a running session" }); return; }
        try {
          const removed = deleteInstance({ workspace_id: workspaceId, instance });
          json(res, 200, removed);
        } catch (err) {
          json(res, 400, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }
      if (route === "/assignments" && req.method === "POST") {
        readBody(req, () => json(res, 413, { ok: false, error: "body too large" })).then(async (body) => {
          if (body == null) return;
          let payload;
          try { payload = JSON.parse(body); } catch (_) { json(res, 400, { ok: false, error: "invalid json" }); return; }
          try {
            const result = await launch(payload);
            json(res, result.ok ? 202 : 400, result);
          } catch (err) {
            json(res, 500, { ok: false, error: (err && err.message) || String(err) });
          }
        });
        return;
      }
      if (route === "/assignments/subscribe" && req.method === "GET") {
        const raw = url.searchParams.get("since");
        const since = raw == null ? NaN : Number(raw);
        subscribe(req, res, since).catch((err) => {
          log(`[${id}] subscribe failed: ${(err && err.stack) || err}`);
          if (!res.headersSent) json(res, 500, { ok: false, error: "subscribe failed" });
        });
        return;
      }
      const progressMatch = route.match(/^\/assignments\/([^/]+)\/progress$/);
      if (progressMatch && req.method === "GET") {
        const aid = decodeURIComponent(progressMatch[1]);
        const row = (db.all(
          "SELECT seq, assignment_id, status, summary, acp_session_id, created_at FROM worker_reports WHERE assignment_id = ? ORDER BY seq DESC LIMIT 1",
          [aid],
        ) || [])[0] || null;
        json(res, 200, {
          ok: true,
          assignmentId: aid,
          active: active.has(aid),
          progress: assignmentProgress.get(aid) || null,
          report: row ? {
            seq: row.seq,
            status: row.status,
            summary: row.summary,
            acpSessionId: row.acp_session_id || null,
            createdAt: row.created_at,
          } : null,
        });
        return;
      }
      const cancelMatch = route.match(/^\/assignments\/([^/]+)\/cancel$/);
      if (cancelMatch && req.method === "POST") {
        const aid = decodeURIComponent(cancelMatch[1]);
        const entry = active.get(aid);
        if (!entry) { json(res, 404, { ok: false, error: "assignment not running" }); return; }
        const prog = assignmentProgress.get(aid);
        if (prog) { prog.state = "cancelling"; prog.updatedAt = new Date().toISOString(); }
        entry.controller.abort();
        json(res, 200, { ok: true, aborted: true });
        return;
      }

      if (route === "/sessions" && req.method === "POST") {
        if (typeof openChat !== "function") {
          json(res, 501, { ok: false, error: "chat sessions are unavailable in this bridge" });
          return;
        }
        readBody(req, () => json(res, 413, { ok: false, error: "body too large" })).then(async (body) => {
          let payload;
          try { payload = body ? JSON.parse(body) : {}; }
          catch (_) { json(res, 400, { ok: false, error: "invalid json" }); return; }
          try {
            const sessionId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            let instanceWorker = worker;
            if (payload.workspace_id != null || payload.instance != null) {
              instanceWorker = resolveInstance({ workspace_id: payload.workspace_id, instance: payload.instance });
              if (!instanceWorker) {
                json(res, 400, { ok: false, error: "unknown worker instance" });
                return;
              }
            }
            const cwd = resolvePayloadCwd(payload.cwd || instanceWorker.workspace);
            const handle = await openChat({
              worker: instanceWorker,
              cwd,
              onUpdate: (fact) => {
                recordChatFact(sessionId, fact);
              },
              logger: { info: () => {}, warn: (...parts) => log(...parts) },
            });
            chatSessions.set(sessionId, handle);
            const nowIso = new Date().toISOString();
            db.run(
              "INSERT INTO chat_sessions (id, workspace_id, instance, cwd, acp_session_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              [sessionId, instanceWorker.workspace_id, instanceWorker.instance, cwd, handle.sessionId || null, "", nowIso, nowIso],
            );
            json(res, 201, {
              ok: true,
              sessionId,
              cwd,
              workspace_id: instanceWorker.workspace_id,
              instance: instanceWorker.instance,
            });
          } catch (err) {
            json(res, 500, { ok: false, error: (err && err.message) || String(err) });
          }
        });
        return;
      }

      if (route === "/sessions" && req.method === "GET") {
        try {
          json(res, 200, chatSessionList());
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }

      const messagesMatch = route.match(/^\/sessions\/([^/]+)\/messages$/);
      if (messagesMatch && req.method === "GET") {
        const sessionId = decodeURIComponent(messagesMatch[1]);
        const rows = db.all(
          "SELECT role, content, created_at FROM chat_messages WHERE session_id = ? ORDER BY id ASC",
          [sessionId],
        );
        json(res, 200, rows.map((row) => ({ role: row.role, content: row.content, createdAt: row.created_at })));
        return;
      }

      const eventsMatch = route.match(/^\/sessions\/([^/]+)\/events$/);
      if (eventsMatch && req.method === "GET") {
        const sessionId = decodeURIComponent(eventsMatch[1]);
        const rawSince = url.searchParams.get("since");
        const since = rawSince == null ? -1 : (Number.isFinite(Number(rawSince)) ? Math.floor(Number(rawSince)) : -1);
        const rows = db.all(
          "SELECT payload FROM chat_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC",
          [sessionId, since],
        );
        const events = [];
        for (const row of rows) {
          try { events.push(JSON.parse(row.payload)); } catch (_) { /* skip broken row */ }
        }
        json(res, 200, events);
        return;
      }

      const chatPayloadMatch = route.match(/^\/sessions\/([^/]+)\/events\/(\d+)\/payload$/);
      if (chatPayloadMatch && req.method === "GET") {
        const sessionId = decodeURIComponent(chatPayloadMatch[1]);
        const seq = Number(chatPayloadMatch[2]);
        const rows = db.all(
          "SELECT seq FROM chat_events WHERE session_id = ? AND seq = ?",
          [sessionId, seq],
        );
        const file = chatPayloadPath(sessionId, seq);
        if (!rows.length || !fs.existsSync(file)) {
          json(res, 404, { ok: false, error: "payload not found" });
          return;
        }
        try {
          json(res, 200, JSON.parse(fs.readFileSync(file, "utf8")));
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }

      const chatCancelMatch = route.match(/^\/sessions\/([^/]+)\/cancel$/);
      if (chatCancelMatch && req.method === "POST") {
        const sessionId = decodeURIComponent(chatCancelMatch[1]);
        const controller = chatPromptAborts.get(sessionId);
        if (controller) controller.abort();
        json(res, 200, { ok: true, stopped: Boolean(controller) });
        return;
      }

      const resumeMatch = route.match(/^\/sessions\/([^/]+)\/resume$/);
      if (resumeMatch && req.method === "POST") {
        const sessionId = decodeURIComponent(resumeMatch[1]);
        const rows = db.all(
          "SELECT id, workspace_id, instance, cwd, acp_session_id FROM chat_sessions WHERE id = ?",
          [sessionId],
        );
        if (!rows.length) { json(res, 404, { ok: false, error: "chat session not found" }); return; }
        const row = rows[0];
        if (chatSessions.has(sessionId)) {
          json(res, 200, { ok: true, sessionId, cwd: row.cwd || "", workspace_id: row.workspace_id, instance: row.instance, active: true });
          return;
        }
        try {
          const handle = await reopenChatSession(sessionId);
          json(res, 200, { ok: true, sessionId, cwd: handle.cwd || row.cwd || "", workspace_id: row.workspace_id, instance: row.instance, resumed: handle.resumed === true });
        } catch (err) {
          json(res, 500, { ok: false, error: (err && err.message) || String(err) });
        }
        return;
      }

      const promptMatch = route.match(/^\/sessions\/([^/]+)\/prompt$/);
      if (promptMatch && req.method === "POST") {
        const sessionId = decodeURIComponent(promptMatch[1]);
        if (!chatSessions.has(sessionId)) {
          try {
            const reopened = await reopenChatSession(sessionId);
            if (!reopened) { json(res, 404, { ok: false, error: "chat session not found" }); return; }
          } catch (err) {
            json(res, 500, { ok: false, error: (err && err.message) || String(err) });
            return;
          }
        }
        const handle = chatSessions.get(sessionId);
        if (!handle) { json(res, 404, { ok: false, error: "chat session not found" }); return; }
        readBody(req, () => json(res, 413, { ok: false, error: "body too large" })).then(async (body) => {
          let payload;
          try { payload = JSON.parse(body); }
          catch (_) { json(res, 400, { ok: false, error: "invalid json" }); return; }
          const controller = new AbortController();
          chatPromptAborts.set(sessionId, controller);
          try {
            const userText = String(payload.text || "");
            recordChatMessage(sessionId, "user", userText);
            beginChatTurn(sessionId, userText);
            const existing = db.all("SELECT title FROM chat_sessions WHERE id = ?", [sessionId]);
            if (existing.length && !existing[0].title) {
              const title = userText.replace(/\s+/g, " ").trim().slice(0, 60);
              db.run("UPDATE chat_sessions SET title = ? WHERE id = ?", [title, sessionId]);
            }
            const answer = await handle.prompt(userText, { signal: controller.signal });
            recordChatMessage(sessionId, "assistant", answer.text || "");
            finishChatTurn(sessionId, answer.stopReason || "completed");
            json(res, 200, { ok: true, stopReason: answer.stopReason, text: answer.text || "" });
          } catch (err) {
            if (controller.signal.aborted) {
              finishChatTurn(sessionId, "cancelled");
              json(res, 200, { ok: true, stopReason: "cancelled", text: "", stopped: true });
            } else {
              const message = (err && err.message) || String(err);
              finishChatTurn(sessionId, "error", { error: message });
              json(res, 500, { ok: false, error: message });
            }
          } finally {
            if (chatPromptAborts.get(sessionId) === controller) chatPromptAborts.delete(sessionId);
          }
        });
        return;
      }

      const taskSessionDelete = route.match(/^\/task-sessions\/(.+)$/);
      if (taskSessionDelete && req.method === "DELETE") {
        const sessionKey = decodeURIComponent(taskSessionDelete[1]);
        const closed = await closeSessionByKey(sessionKey);
        json(res, 200, { ok: true, closed, sessionKey });
        return;
      }

      const sessionDelete = route.match(/^\/sessions\/([^/]+)$/);
      if (sessionDelete && req.method === "DELETE") {
        const sessionId = decodeURIComponent(sessionDelete[1]);
        const forget = url.searchParams.get("forget") === "1";
        const handle = chatSessions.get(sessionId);
        if (!handle && !forget) { json(res, 404, { ok: false, error: "chat session not found" }); return; }
        Promise.resolve()
          .then(() => (handle ? handle.close() : null))
          .catch(() => {})
          .then(() => {
            chatSessions.delete(sessionId);
            const controller = chatPromptAborts.get(sessionId);
            if (controller) controller.abort();
            if (forget) {
              db.run("DELETE FROM chat_messages WHERE session_id = ?", [sessionId]);
              db.run("DELETE FROM chat_events WHERE session_id = ?", [sessionId]);
              db.run("DELETE FROM chat_sessions WHERE id = ?", [sessionId]);
              chatEventMeta.delete(sessionId);
              try { fs.rmSync(path.join(payloadDir, sessionId), { recursive: true, force: true }); } catch (_) { /* ignore */ }
            }
            json(res, 200, { ok: true, closed: Boolean(handle), forgotten: forget });
          });
        return;
      }

      json(res, 404, { ok: false, error: "not found" });
    });

    await new Promise((resolve, rejectListen) => {
      httpServer.once("error", rejectListen);
      httpServer.listen(port, host, () => { httpServer.removeListener("error", rejectListen); resolve(); });
    });
    const address = httpServer.address();
    log(`[${id}] worker bridge on http://${host}:${address.port} (worker ${worker.id})`);
    if (!await sendReady()) log(`[${id}] sd_notify READY was not delivered`);

    const advertisedHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    return {
      id,
      address,
      url: `http://${advertisedHost}:${address.port}`,
      token: serviceToken,
      state: { active, settled, chatSessions },
      stop: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export default { startWorkerBridge };
