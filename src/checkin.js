"use strict";

// CodeBuddy / WorkBuddy daily check-in (Buddy 加油站) using the CLI OAuth
// credentials on this host. Ported from the desktop workbuddy-daily-checkin
// skill: check today's status first, claim only when not yet checked in, and
// record the latest result under data/checkin.json for status/console views.
// The access token is read from disk only, never logged or returned.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DATA_DIR } from "./paths.js";

const DEFAULT_ENDPOINT = "https://copilot.tencent.com";
const TIMEOUT_MS = 25000;
const STATE_FILE = path.join(DATA_DIR, "checkin.json");

export function authFile() {
  if (process.env.CODEBUDDY_AUTH_FILE) return process.env.CODEBUDDY_AUTH_FILE;
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info");
}

function readSession() {
  const file = authFile();
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { error: `未找到或无法读取 CodeBuddy 登录凭据（${file}）` };
  }
  let session;
  try {
    session = JSON.parse(raw);
  } catch (_) {
    return { error: "CodeBuddy 登录凭据格式无效，请重新登录" };
  }
  const auth = (session && session.auth) || {};
  const token = auth.accessToken;
  if (typeof token !== "string" || !token) {
    return { error: "登录凭据中没有可用的 accessToken（需要明文 CLI 凭据）" };
  }
  return { session, token };
}

function headersOf(session, token) {
  const account = session.account || {};
  const auth = session.auth || {};
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    "X-User-Id": String(account.uid || ""),
    "User-Agent": "WorkBuddy",
  };
  if (account.enterpriseId) {
    headers["X-Enterprise-Id"] = String(account.enterpriseId);
    headers["X-Tenant-Id"] = String(account.enterpriseId);
  }
  if (auth.domain) headers["X-Domain"] = String(auth.domain);
  return headers;
}

function endpointOf(session) {
  const value = String(((session.auth || {}).endpoint) || DEFAULT_ENDPOINT).trim();
  return value.startsWith("http://") || value.startsWith("https://") ? value : DEFAULT_ENDPOINT;
}

function dig(data, key) {
  if (!data || typeof data !== "object") return null;
  if (data[key] !== undefined && data[key] !== null) return data[key];
  for (const wrapper of ["data", "result", "resp", "response"]) {
    const inner = data[wrapper];
    if (inner && typeof inner === "object") {
      const value = dig(inner, key);
      if (value !== undefined && value !== null) return value;
    }
  }
  return null;
}

async function postJson(url, headers, { retries = [2000, 5000] } = {}) {
  let last = { code: -1, body: { error: "network" } };
  const delays = [0, ...retries];
  for (let index = 0; index < delays.length; index += 1) {
    if (delays[index]) await new Promise((resolve) => setTimeout(resolve, delays[index]));
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: "{}",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await response.text();
      let body;
      try { body = text ? JSON.parse(text) : {}; } catch (_) { body = { raw: text.slice(0, 400) }; }
      if (response.status >= 200 && response.status < 300) return { code: response.status, body };
      last = { code: response.status, body };
    } catch (err) {
      last = { code: -1, body: { error: String((err && err.message) || err) } };
    }
  }
  return last;
}

function saveState(state) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch (_) {
    // The check-in result still returns even when the cache cannot be written.
  }
}

export function readSavedCheckin() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (_) {
    return null;
  }
}

function snapshotFromData(data) {
  const todayCredit = dig(data, "today_credit") ?? dig(data, "daily_credit");
  return {
    active: dig(data, "active"),
    activity_name: dig(data, "activity_name"),
    checked_in: Boolean(dig(data, "today_checked_in")),
    streak_days: dig(data, "streak_days"),
    total_credits: dig(data, "total_credits"),
    today_credit: todayCredit,
    is_streak_day: dig(data, "is_streak_day"),
  };
}

export async function checkinStatus() {
  const loaded = readSession();
  if (loaded.error) {
    const result = { result: "AUTH_ERROR", report: loaded.error, needs_attention: true, at: new Date().toISOString() };
    saveState({ ...result, snapshot: null });
    return { ...result, ok: false };
  }
  const { session, token } = loaded;
  const response = await postJson(`${endpointOf(session).replace(/\/+$/, "")}/v2/billing/meter/checkin-activity-status`, headersOf(session, token));
  let result;
  if (response.code === 401 || response.code === 403) {
    result = { result: "AUTH_ERROR", report: "登录态已失效，请重新登录 CodeBuddy", needs_attention: true, ok: false };
  } else if (response.code === -1) {
    result = { result: "NETWORK", report: `网络不可达：${(response.body && response.body.error) || ""}`, ok: false };
  } else if (response.code < 200 || response.code >= 300) {
    result = { result: "ERROR", report: `签到接口返回异常 HTTP ${response.code}`, http: response.code, ok: false };
  } else {
    const snapshot = snapshotFromData(response.body || {});
    result = {
      ok: true,
      result: snapshot.active === false ? "INACTIVE" : (snapshot.checked_in ? "ALREADY" : "UNCHECKED"),
      report: snapshot.active === false
        ? "签到活动当前未开启"
        : (snapshot.checked_in ? "今日已签到" : "今日尚未签到"),
      snapshot,
    };
  }
  saveState({ ...result, at: new Date().toISOString() });
  return result;
}

export async function checkinAuto() {
  const loaded = readSession();
  if (loaded.error) {
    const result = { result: "AUTH_ERROR", report: loaded.error, needs_attention: true, at: new Date().toISOString() };
    saveState({ ...result, snapshot: null });
    return result;
  }
  const { session, token } = loaded;
  const endpoint = endpointOf(session).replace(/\/+$/, "");
  const headers = headersOf(session, token);
  const first = await postJson(`${endpoint}/v2/billing/meter/checkin-activity-status`, headers);
  if (first.code === 401 || first.code === 403) {
    const result = { result: "AUTH_ERROR", report: "登录态已失效，请重新登录 CodeBuddy", needs_attention: true };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  if (first.code === -1) {
    const result = { result: "NETWORK", report: `网络不可达：${(first.body && first.body.error) || ""}` };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  if (first.code < 200 || first.code >= 300) {
    const result = { result: "ERROR", report: `签到接口返回异常（HTTP ${first.code}）`, http: first.code };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  const data = first.body || {};
  const snapshot = snapshotFromData(data);
  if (snapshot.active === false) {
    const result = { result: "INACTIVE", report: "签到活动当前未开启", snapshot };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  if (snapshot.checked_in) {
    const result = {
      result: "ALREADY",
      report: `今日已签到（连续 ${snapshot.streak_days} 天，累计 ${snapshot.total_credits} 积分）`,
      checked_in: true,
      streak_days: snapshot.streak_days,
      total_credits: snapshot.total_credits,
      snapshot,
    };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }

  const claim = await postJson(`${endpoint}/v2/billing/meter/daily-checkin`, headers);
  if (claim.code === 401 || claim.code === 403) {
    const result = { result: "AUTH_ERROR", report: "登录态已失效，请重新登录 CodeBuddy", needs_attention: true, snapshot };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  if (claim.code === -1) {
    const result = { result: "NETWORK", report: "领取请求未送达，稍后重试", snapshot };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  const claimBody = claim.body || {};
  if (dig(claimBody, "code") === 10001 || String(dig(claimBody, "msg") || "").includes("已签到")) {
    const result = {
      result: "ALREADY",
      report: `今日已签过（服务端判定已领取，连续 ${snapshot.streak_days} 天，累计 ${snapshot.total_credits} 积分）`,
      checked_in: true,
      streak_days: snapshot.streak_days,
      total_credits: snapshot.total_credits,
      snapshot,
    };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  const credit = dig(claimBody, "credit");
  if (credit !== null && credit !== undefined) {
    const fresh = await checkinStatus();
    const snap = (fresh.snapshot) || snapshot;
    const result = {
      result: "CLAIMED",
      report: `成功领取 ${credit} 积分（连续 ${snap.streak_days} 天，累计 ${snap.total_credits} 积分）`,
      credit,
      streak_days: snap.streak_days,
      total_credits: snap.total_credits,
      checked_in: true,
      snapshot: snap,
    };
    saveState({ ...result, at: new Date().toISOString() });
    return result;
  }
  const message = String(dig(claimBody, "msg") || dig(claimBody, "code") || "未知返回");
  const result = { result: "ERROR", report: `领取失败：${message}（HTTP ${claim.code}）`, http: claim.code, snapshot };
  saveState({ ...result, at: new Date().toISOString() });
  return result;
}

export default { authFile, checkinStatus, checkinAuto, readSavedCheckin };
