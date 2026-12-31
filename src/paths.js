"use strict";

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(PROJECT_ROOT, "data");
export const CONFIG_FILE = process.env.CODEBUDDY_SERVICE_CONFIG
  ? path.resolve(process.env.CODEBUDDY_SERVICE_CONFIG)
  : path.join(PROJECT_ROOT, "codebuddy.json");

export default { PROJECT_ROOT, DATA_DIR, CONFIG_FILE };
