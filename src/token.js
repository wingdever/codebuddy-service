"use strict";

// Shared bearer token for the local HTTP surface. The endpoint binds loopback,
// but loopback is not an identity boundary: any process running as the same OS
// user could dispatch assignments or read reports. The 0600 token file is the
// minimum trust boundary. CODEBUDDY_SERVICE_TOKEN wins when set.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function tokenFile({ dir } = {}) {
  if (!dir) throw new TypeError("token needs a directory");
  return path.join(dir, "service-token");
}

export function readToken({ dir, env = process.env } = {}) {
  if (env && env.CODEBUDDY_SERVICE_TOKEN) return String(env.CODEBUDDY_SERVICE_TOKEN);
  try {
    const value = fs.readFileSync(tokenFile({ dir }), "utf8").trim();
    return value || null;
  } catch (_) {
    return null;
  }
}

export function ensureToken({ dir, env = process.env } = {}) {
  if (env && env.CODEBUDDY_SERVICE_TOKEN) return String(env.CODEBUDDY_SERVICE_TOKEN);
  const file = tokenFile({ dir });
  const existing = readToken({ dir, env: { ...env, CODEBUDDY_SERVICE_TOKEN: "" } });
  if (existing) return existing;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = crypto.randomBytes(32).toString("hex");
  try {
    const fd = fs.openSync(file, "wx", 0o600);
    fs.writeFileSync(fd, token);
    fs.closeSync(fd);
    return token;
  } catch (err) {
    if (err && err.code === "EEXIST") return readToken({ dir, env: { ...env, CODEBUDDY_SERVICE_TOKEN: "" } });
    throw err;
  }
}

export function authHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export default { tokenFile, readToken, ensureToken, authHeaders };
