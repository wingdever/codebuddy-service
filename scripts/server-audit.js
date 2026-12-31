#!/usr/bin/env node
"use strict";

// Dispatch one read-only server audit assignment to a running
// codebuddy-service instance. Intended for the server-audit systemd timer.
// Usage: node scripts/server-audit.js [--workspace-id 3] [--instance 1]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const workspaceId = Number(process.env.CODEBUDDY_AUDIT_WORKSPACE_ID || option("--workspace-id", "3"));
const instance = Number(process.env.CODEBUDDY_AUDIT_INSTANCE || option("--instance", "1"));
const endpoint = String(process.env.CODEBUDDY_SERVICE_URL || "http://127.0.0.1:18870").replace(/\/+$/, "");
const token = process.env.CODEBUDDY_SERVICE_TOKEN
  || fs.readFileSync(path.join(REPO_ROOT, "data", "service-token"), "utf8").trim();
const promptFile = process.env.CODEBUDDY_AUDIT_PROMPT || path.join(REPO_ROOT, "prompts", "server-audit.md");
const prompt = fs.readFileSync(promptFile, "utf8");

const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const assignmentId = `server-audit-${stamp}`;

const response = await fetch(`${endpoint}/assignments`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ assignmentId, prompt, workspace_id: workspaceId, instance }),
});
const text = await response.text();
if (!response.ok) {
  process.stderr.write(`server-audit: dispatch failed (${response.status}): ${text}\n`);
  process.exit(1);
}
process.stdout.write(`server-audit: dispatched ${assignmentId} -> ${endpoint} (workspace_id=${workspaceId}, instance=${instance})\n`);
