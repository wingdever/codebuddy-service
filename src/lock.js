"use strict";

// Single-owner lock for the service process: one lock file = one running
// service. Creation is atomic (open with "wx"), so two processes racing at
// boot cannot both conclude "no lock".

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

export function lockFile(instanceId, { dir } = {}) {
  const id = String(instanceId || "");
  if (!id) throw new TypeError("lock needs an instanceId");
  if (!dir) throw new TypeError("lock needs a directory");
  return path.join(dir, `run-${id.replace(/[^a-zA-Z0-9._-]/g, "_")}.lock`);
}

function alive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (_) {
    return false;
  }
}

function readHolder(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (_) { return null; }
}

export function acquireLock(instanceId, { dir, now = Date.now } = {}) {
  const file = lockFile(instanceId, { dir });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeFileSync(fd, payload);
      fs.closeSync(fd);
      return { ok: true, file, pid: process.pid };
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      const holder = readHolder(file);
      if (holder && holder.pid && alive(holder.pid)) {
        return { ok: false, file, pid: Number(holder.pid), holder };
      }
      try { fs.unlinkSync(file); } catch (_) { /* someone else removed it */ }
    }
  }
  const holder = readHolder(file);
  if (!holder || !holder.pid) return { ok: false, file, holder };
  return { ok: false, file, pid: Number(holder.pid), holder };
}

export function releaseLock(file) {
  try {
    const holder = readHolder(file);
    if (holder && Number(holder.pid) === process.pid) fs.unlinkSync(file);
  } catch (_) {
    // nothing to release
  }
}

export default { acquireLock, releaseLock, lockFile };
