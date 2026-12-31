#!/usr/bin/env node
"use strict";

// Render a service template to stdout. The caller decides where the result
// goes; this script never writes outside the repository.
//
//   node scripts/render-service.js deploy/codebuddy-service.service.tpl \
//     --var REPO_ROOT=/path/to/codebuddy-service --var NODE_BIN=/usr/bin/node \
//     --var NODE_DIR=/usr/bin --var USER_PATH=/usr/local/bin:/usr/bin:/bin
//
// Placeholders are @NAME@ and every name in the template must be supplied.

import fs from "node:fs";

function parseArgs(argv) {
  const vars = Object.create(null);
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--var") {
      const pair = argv[++i] || "";
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new Error(`--var expects NAME=VALUE, got "${pair}"`);
      vars[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (arg.startsWith("--var=")) {
      const pair = arg.slice("--var=".length);
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new Error(`--var expects NAME=VALUE, got "${pair}"`);
      vars[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else {
      positional.push(arg);
    }
  }
  return { file: positional[0], vars };
}

function main() {
  const { file, vars } = parseArgs(process.argv.slice(2));
  if (!file) {
    process.stderr.write("usage: render-service.js <template> [--var NAME=VALUE ...]\n");
    process.exit(1);
  }
  const template = fs.readFileSync(file, "utf8");
  const rendered = template.replace(/@([A-Z][A-Z0-9_]*)@/g, (match, name) => {
    if (!(name in vars)) throw new Error(`missing template variable: ${match}`);
    return vars[name];
  });
  process.stdout.write(rendered);
}

main();
