"use strict";

// Service config and worker instances. codebuddy.json is owned by this service:
// the worker (how to drive CodeBuddy over ACP) and the instances it can run
// (workspace path plus optional per-instance args/env overrides). Instances are
// numbered inside a workspace, so an instance is addressed by (workspace_id,
// instance) or by its derived id "codebuddy:<workspace_id>:<instance>".

import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE } from "./paths.js";

const DEFAULT_WORKER = {
  command: "codebuddy",
  args: ["--acp", "--permission-mode", "bypassPermissions"],
  env: {},
};

function readJSON(file, fallback) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const worker = cfg.worker && typeof cfg.worker === "object" && !Array.isArray(cfg.worker) ? cfg.worker : {};
  return {
    host: cfg.host === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1",
    port: Number.isInteger(cfg.port) ? cfg.port : 18870,
    worker: {
      name: typeof worker.name === "string" ? worker.name : "CodeBuddy",
      description: typeof worker.description === "string"
        ? worker.description
        : "External CodeBuddy agent over ACP with full host permissions",
      command: typeof worker.command === "string" && worker.command.trim() ? worker.command : DEFAULT_WORKER.command,
      args: Array.isArray(worker.args) ? worker.args.filter((arg) => typeof arg === "string") : DEFAULT_WORKER.args.slice(),
      env: worker.env && typeof worker.env === "object" && !Array.isArray(worker.env) ? { ...worker.env } : {},
    },
    instances: Array.isArray(cfg.instances) ? cfg.instances.filter((row) => row && typeof row === "object") : [],
  };
}

export function readConfig(file = CONFIG_FILE) {
  return normalizeConfig(readJSON(file, {}));
}

export function writeConfig(config, file = CONFIG_FILE) {
  const next = normalizeConfig(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return next;
}

export function workerTemplate(config) {
  return {
    id: "codebuddy",
    type: "codebuddy",
    name: config.worker.name,
    description: config.worker.description,
    command: config.worker.command,
    args: config.worker.args.slice(),
    env: { ...config.worker.env },
  };
}

function buildInstance(config, data) {
  const workspaceId = Number(data.workspace_id);
  const instance = Number(data.instance);
  const workspace = typeof data.workspace === "string" ? data.workspace : "";
  const template = workerTemplate(config);
  const overrides = data.env && typeof data.env === "object" && !Array.isArray(data.env) ? data.env : {};
  return {
    id: `codebuddy:${workspaceId}:${instance}`,
    type: "codebuddy",
    workspace_id: workspaceId,
    instance,
    workspace,
    name: typeof data.name === "string" && data.name ? data.name : `${path.basename(workspace) || workspaceId} #${instance}`,
    description: typeof data.description === "string" ? data.description : template.description,
    command: typeof data.command === "string" && data.command.trim() ? data.command : template.command,
    args: Array.isArray(data.args) ? data.args.filter((arg) => typeof arg === "string") : template.args.slice(),
    env: { ...template.env, ...overrides },
  };
}

export function listInstances(file = CONFIG_FILE) {
  const config = readConfig(file);
  return config.instances
    .filter((row) => Number.isSafeInteger(Number(row.workspace_id)) && Number(row.workspace_id) > 0
      && Number.isSafeInteger(Number(row.instance)) && Number(row.instance) > 0
      && typeof row.workspace === "string" && row.workspace)
    .map((row) => buildInstance(config, row));
}

export function findInstance({ workspace_id, instance, id } = {}, file = CONFIG_FILE) {
  const instances = listInstances(file);
  if (id != null) {
    const wanted = String(id);
    return instances.find((worker) => worker.id === wanted) || null;
  }
  const ws = Number(workspace_id);
  const n = Number(instance);
  if (!Number.isSafeInteger(ws) || !Number.isSafeInteger(n)) return null;
  return instances.find((worker) => worker.workspace_id === ws && worker.instance === n) || null;
}

export function createInstance({ workspace_id, workspace, name = "", description = "" } = {}, file = CONFIG_FILE) {
  const ws = Number(workspace_id);
  if (!Number.isSafeInteger(ws) || ws <= 0) throw new Error("workspace_id must be a positive integer");
  if (typeof workspace !== "string" || !workspace.trim()) throw new Error("workspace path is required");
  const config = readConfig(file);
  const existing = config.instances.filter((row) => Number(row.workspace_id) === ws);
  const instance = existing.reduce((max, row) => Math.max(max, Number(row.instance) || 0), 0) + 1;
  const row = { workspace_id: ws, instance, workspace: workspace.trim() };
  if (typeof name === "string" && name.trim()) row.name = name.trim();
  if (typeof description === "string" && description.trim()) row.description = description.trim();
  config.instances.push(row);
  writeConfig(config, file);
  return buildInstance(config, row);
}

export function deleteInstance({ workspace_id, instance } = {}, file = CONFIG_FILE) {
  const ws = Number(workspace_id);
  const n = Number(instance);
  if (!Number.isSafeInteger(ws) || !Number.isSafeInteger(n)) throw new Error("workspace_id and instance must be integers");
  const config = readConfig(file);
  const index = config.instances.findIndex((row) => Number(row.workspace_id) === ws && Number(row.instance) === n);
  if (index < 0) throw new Error("instance not found");
  const [removed] = config.instances.splice(index, 1);
  writeConfig(config, file);
  return buildInstance(config, removed);
}

export default {
  readConfig,
  writeConfig,
  workerTemplate,
  listInstances,
  findInstance,
  createInstance,
  deleteInstance,
};
