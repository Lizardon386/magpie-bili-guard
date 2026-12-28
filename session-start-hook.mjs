#!/usr/bin/env node
/**
 * Claude Code SessionStart integration.
 * 1. Run bili's official bootstrap unchanged.
 * 2. Ensure this package's runtime is healthy (plugin-hosted or standalone).
 * 3. Only after health succeeds, pin Claude chat + MCP to the guard port and
 *    remove duplicate/legacy hooks. Any failure leaves bili's direct fallback.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./lib/config.mjs";
import { defaultBiliBootstrap, HOME, writeJsonAtomic } from "./lib/util.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "cli.mjs");
const SELF_HOOK = path.join(HERE, "session-start-hook.mjs").replace(/\\/g, "/");
const GUARD_HOOK_MARKER = "--magpie-bili-guard";
const SELF_HOOK_COMMAND = `node ${SELF_HOOK} ${GUARD_HOOK_MARKER}`;
const BILI_BOOTSTRAP = defaultBiliBootstrap();
const CONFIG = loadConfig();
const GUARD_ORIGIN = `http://${CONFIG.host}:${CONFIG.port}`;
const DEFAULT_SUFFIX = "/bili/http://127.0.0.1:3425";

let payload = "";
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { payload += chunk; });
process.stdin.once("end", () => { void main(); });
setTimeout(() => { void main(); }, 3000);

function normalizedCommand(hook) {
  return typeof hook?.command === "string" ? hook.command.replace(/\\/g, "/") : "";
}

function isGuardHook(hook) {
  const command = normalizedCommand(hook);
  return command.includes("bili-subagent-shim")
    || (command.includes("session-start-hook.mjs")
      && (command.includes(GUARD_HOOK_MARKER) || command.includes("magpie-bili-guard")));
}

function pinSettings() {
  const settingsPath = path.join(HOME, ".claude", "settings.json");
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  let changed = false;
  if (settings.env && typeof settings.env === "object") {
    const current = settings.env.ANTHROPIC_BASE_URL;
    let suffix = DEFAULT_SUFFIX;
    if (typeof current === "string") {
      const index = current.indexOf("/bili/");
      if (index !== -1) suffix = current.slice(index);
    }
    const target = `${GUARD_ORIGIN}${suffix}`;
    if (current !== target) {
      settings.env.ANTHROPIC_BASE_URL = target;
      changed = true;
    }
  }
  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};
  if (!Array.isArray(settings.hooks.SessionStart)) settings.hooks.SessionStart = [];
  {
    const next = [];
    let sawWrapper = false;
    for (const entry of settings.hooks.SessionStart) {
      const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
      const hasWrapper = hooks.some(isGuardHook);
      const unrelated = hooks.filter((hook) => {
        const command = normalizedCommand(hook);
        return !isGuardHook(hook) && !command.includes("claude-native-bootstrap");
      });
      if (hasWrapper && !sawWrapper) {
        sawWrapper = true;
        next.push({ hooks: [{ type: "command", command: SELF_HOOK_COMMAND }] });
      }
      if (unrelated.length > 0) next.push({ ...entry, hooks: unrelated });
    }
    if (!sawWrapper) next.unshift({ hooks: [{ type: "command", command: SELF_HOOK_COMMAND }] });
    if (JSON.stringify(settings.hooks.SessionStart) !== JSON.stringify(next)) {
      settings.hooks.SessionStart = next;
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(settingsPath, settings);
}

function pinMcpProxy() {
  const claudeJsonPath = path.join(HOME, ".claude.json");
  if (!fs.existsSync(claudeJsonPath)) return;
  const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
  const env = claudeJson?.mcpServers?.bili?.env;
  if (env && env.BILI_MCP_PROXY !== GUARD_ORIGIN) {
    env.BILI_MCP_PROXY = GUARD_ORIGIN;
    writeJsonAtomic(claudeJsonPath, claudeJson);
  }
}

function pinAll() {
  pinSettings();
  pinMcpProxy();
}

async function main() {
  if (started) return;
  started = true;
  let stdout = "";
  try {
    if (BILI_BOOTSTRAP && fs.existsSync(BILI_BOOTSTRAP)) {
      const result = spawnSync(process.execPath, [BILI_BOOTSTRAP], {
        input: payload,
        encoding: "utf8",
        timeout: 20_000,
        windowsHide: true,
        env: process.env,
      });
      stdout = result.stdout || "";
      if (result.stderr) process.stderr.write(result.stderr);
    }
  } catch (error) {
    process.stderr.write(`bili bootstrap hook error (non-fatal): ${error?.message || error}\n`);
  }

  try {
    const ensured = spawnSync(process.execPath, [CLI, "ensure"], {
      input: "",
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      env: process.env,
    });
    if (ensured.stderr) process.stderr.write(ensured.stderr);
    if (ensured.status !== 0) throw new Error(`guard ensure exited ${ensured.status}`);
    pinAll();
    // bili bootstrap and concurrently starting clients may write settings just
    // after us. Re-check twice; never repin unless ensure already succeeded.
    for (const delay of [1200, 1800]) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      pinAll();
    }
  } catch (error) {
    process.stderr.write(`magpie-bili-guard setup failed; keeping direct bili fallback: ${error?.message || error}\n`);
  }

  process.stdout.write(stdout || "");
  process.exit(0);
}
