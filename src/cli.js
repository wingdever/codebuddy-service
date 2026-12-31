#!/usr/bin/env node
"use strict";

// CLI for codebuddy-service.
//
//   node src/cli.js serve [--host <addr>] [--port <n>] [--config <file>]
//   node src/cli.js instances [--config <file>]
//   node src/cli.js status [--config <file>]
//
// serve runs the long-lived HTTP/SSE service (systemd unit:
// deploy/codebuddy-service.service.tpl). instances and status inspect the local
// config and CodeBuddy login state without touching a running service.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";

import { CONFIG_FILE, DATA_DIR } from "./paths.js";
import * as config from "./config.js";
import { tokenFile } from "./token.js";
import { startWorkerBridge } from "./runtime.js";
import { openAcpSession } from "./acp-session.js";
import { openChatSession } from "./chat-session.js";
import { checkinAuto, checkinStatus, quotaStatus } from "./checkin.js";

function parseArgs(argv) {
  const out = { command: null, positionals: [], config: CONFIG_FILE, host: null, port: null, quiet: false, json: false, help: false };
  const rest = argv.slice();
  if (rest[0] && !rest[0].startsWith("-")) out.command = rest.shift();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--quiet") out.quiet = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--config") out.config = path.resolve(rest[++i] || "");
    else if (arg.startsWith("--config=")) out.config = path.resolve(arg.slice("--config=".length));
    else if (arg === "--host") out.host = rest[++i];
    else if (arg.startsWith("--host=")) out.host = arg.slice("--host=".length);
    else if (arg === "--port") out.port = Number(rest[++i]);
    else if (arg.startsWith("--port=")) out.port = Number(arg.slice("--port=".length));
    else if (!arg.startsWith("-")) out.positionals.push(arg);
    else throw new Error(`unknown argument "${arg}"`);
  }
  return out;
}

const HELP = `usage: codebuddy-service <command> [options]

Commands:
  serve                       run the long-lived CodeBuddy worker service
  instances                   list worker instances from the config
  status                      show config, service token, CLI and login state
  checkin [status]            daily CodeBuddy check-in (default: check then claim)
  quota                       remaining CodeBuddy account credits

Options:
  --config <file>             config file (default: <repo>/codebuddy.json)
  --json                      machine-readable output (checkin)
  --host <addr>               override listen host (127.0.0.1 or 0.0.0.0)
  --port <n>                  override listen port
  --quiet                     suppress request logs (serve only)`;

function readConfigOrThrow(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`config file not found: ${file} (copy codebuddy.example.json to codebuddy.json first)`);
  }
  return config.readConfig(file);
}

function authState() {
  const base = path.join(process.env.HOME || os.homedir(), ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth");
  const file = path.join(base, "Tencent-Cloud.coding-copilot.info");
  return { file, present: fs.existsSync(file) };
}

function cliVersion() {
  try {
    return execFileSync("codebuddy", ["--version"], { encoding: "utf8", timeout: 8000 }).trim();
  } catch (err) {
    return `unavailable (${(err && err.message) || err})`;
  }
}

async function serve(args) {
  const cfg = readConfigOrThrow(args.config);
  const host = args.host || cfg.host;
  const port = args.port != null ? args.port : cfg.port;
  const worker = config.workerTemplate(cfg);
  const log = args.quiet
    ? () => {}
    : (...parts) => process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${parts.join(" ")}\n`);

  const bridge = await startWorkerBridge({
    instanceId: worker.id,
    worker,
    host,
    port,
    configFile: args.config,
    log,
    deps: {
      openWorkerSession: openAcpSession,
      openChatSession,
    },
  });
  log(`[codebuddy] listening ${host}:${bridge.address.port} (config ${args.config})`);

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log(`[codebuddy] ${signal}, closing`);
    await bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  await new Promise(() => {});
}

function printInstances(args) {
  const instances = config.listInstances(args.config);
  if (!instances.length) {
    process.stdout.write("no instances configured\n");
    return;
  }
  for (const worker of instances) {
    process.stdout.write(`${worker.id}\t${worker.name}\t${worker.workspace}\n`);
  }
}

function printStatus(args) {
  const cfg = config.readConfig(args.config);
  const auth = authState();
  process.stdout.write([
    `config: ${args.config}${fs.existsSync(args.config) ? "" : " (missing)"}`,
    `listen: ${cfg.host}:${cfg.port}`,
    `token: ${tokenFile({ dir: DATA_DIR })}${fs.existsSync(tokenFile({ dir: DATA_DIR })) ? "" : " (created on first serve)"}`,
    `instances: ${cfg.instances.length}`,
    `codebuddy: ${cliVersion()}`,
    `login: ${auth.present ? `present (${auth.file})` : "missing"}`,
  ].join("\n") + "\n");
}

async function runQuota(args) {
  const result = await quotaStatus();
  if (args.json) process.stdout.write(JSON.stringify(result) + "\n");
  else process.stdout.write(`${result.report || result.result}\n`);
  if (!result.ok) process.exitCode = 1;
}

async function runCheckin(args) {
  const action = args.positionals[0] || "auto";
  const result = action === "status" ? await checkinStatus() : await checkinAuto();
  if (args.json) process.stdout.write(JSON.stringify(result) + "\n");
  else process.stdout.write(`${result.report || result.result}\n`);
  const ok = ["CLAIMED", "ALREADY", "INACTIVE"].includes(result.result || (result.snapshot && result.snapshot.checked_in ? "ALREADY" : ""));
  if (!ok) process.exitCode = 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.command) {
    process.stdout.write(HELP + "\n");
    return;
  }
  if (args.command === "serve") return serve(args);
  if (args.command === "instances") return printInstances(args);
  if (args.command === "status") return printStatus(args);
  if (args.command === "checkin") return runCheckin(args);
  if (args.command === "quota") return runQuota(args);
  throw new Error(`unknown command "${args.command}"`);
}

main().catch((err) => {
  process.stderr.write(`[codebuddy-service] ${(err && err.stack) || err}\n`);
  process.exit(1);
});
