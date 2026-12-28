#!/usr/bin/env node
/** Restore Claude Code chat/MCP directly to bili and stop only this package's runtime. */
import fs from "node:fs";
import path from "node:path";
import { loadConfig, SERVICE_NAME } from "./lib/config.mjs";
import { defaultBiliBootstrap, HOME, requestJson, writeJsonAtomic } from "./lib/util.mjs";

const config = loadConfig();
const guardOrigin = `http://${config.host}:${config.port}`;
const biliOrigin = `http://${config.targetHost}:${config.targetPort}`;

const settingsPath = path.join(HOME, ".claude", "settings.json");
if (fs.existsSync(settingsPath)) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  if (typeof settings?.env?.ANTHROPIC_BASE_URL === "string") {
    settings.env.ANTHROPIC_BASE_URL = settings.env.ANTHROPIC_BASE_URL.replace(guardOrigin, biliOrigin);
  }
  if (Array.isArray(settings?.hooks?.SessionStart)) {
    settings.hooks.SessionStart = settings.hooks.SessionStart
      .map((entry) => ({
        ...entry,
        hooks: Array.isArray(entry.hooks) ? entry.hooks.filter((hook) => {
          const command = typeof hook?.command === "string" ? hook.command.replace(/\\/g, "/") : "";
          const isGuardHook = command.includes("bili-subagent-shim")
            || (command.includes("session-start-hook.mjs")
              && (command.includes("--magpie-bili-guard") || command.includes("magpie-bili-guard")));
          return !isGuardHook && !command.includes("claude-native-bootstrap");
        }) : entry.hooks,
      }))
      .filter((entry) => !Array.isArray(entry.hooks) || entry.hooks.length > 0);
    const bootstrap = defaultBiliBootstrap();
    if (bootstrap) {
      settings.hooks.SessionStart.push({
        hooks: [{ type: "command", command: `node ${bootstrap.replace(/\\/g, "/")}` }],
      });
    }
  }
  writeJsonAtomic(settingsPath, settings);
  console.log("reverted:", settingsPath);
}

const claudeJsonPath = path.join(HOME, ".claude.json");
if (fs.existsSync(claudeJsonPath)) {
  const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
  const env = claudeJson?.mcpServers?.bili?.env;
  if (env && env.BILI_MCP_PROXY === guardOrigin) {
    env.BILI_MCP_PROXY = biliOrigin;
    writeJsonAtomic(claudeJsonPath, claudeJson);
    console.log("reverted:", claudeJsonPath);
  }
}

try {
  const result = await requestJson(`${guardOrigin}/__bili-guard/health`, 3000);
  const health = result.json;
  if (health?.service === SERVICE_NAME && health.pid && health.pid !== process.pid) {
    process.kill(health.pid, "SIGTERM");
    console.log("stopped guard runtime pid:", health.pid);
  }
} catch {
  console.log("guard runtime was not running; nothing to stop");
}
console.log("Done. Restart Claude sessions to reload ANTHROPIC_BASE_URL and MCP env.");
