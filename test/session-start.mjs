import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = path.join(ROOT, "session-start-hook.mjs");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"ok":true}');
});
const targetPort = await new Promise((resolve) => upstream.listen(0, "127.0.0.1", () => resolve(upstream.address().port)));
const port = await freePort();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-guard-hook-home-"));
const stateDir = path.join(home, "state");
fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
const settingsPath = path.join(home, ".claude", "settings.json");
const claudeJsonPath = path.join(home, ".claude.json");
fs.writeFileSync(settingsPath, JSON.stringify({
  env: {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:18789/bili/http://127.0.0.1:3425",
    DISABLE_AUTO_COMPACT: "1",
    CLAUDE_CODE_SUBAGENT_MODEL: "cheap/model",
  },
  hooks: {
    SessionStart: [
      { hooks: [{ type: "command", command: "node C:/old/billion-context/dist/claude-native-bootstrap.js" }] },
      { hooks: [{ type: "command", command: "node D:/old/bili-subagent-shim/session-start-hook.mjs" }] },
      { hooks: [{ type: "command", command: "node D:/other/hook.mjs" }] },
    ],
  },
}, null, 2));
fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { bili: { env: { BILI_MCP_PROXY: "http://127.0.0.1:18789" } } } }));

const runtimeChild = spawn(process.execPath, [
  path.join(ROOT, "cli.mjs"), "start",
  "--port", String(port), "--target-port", String(targetPort), "--state-dir", stateDir,
], { stdio: ["ignore", "pipe", "pipe"] });
let runtimeReady = false;
for (let i = 0; i < 100; i++) {
  if (runtimeChild.exitCode !== null) throw new Error(`guard runtime exited early: ${runtimeChild.exitCode}`);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__bili-guard/health`);
    const health = await response.json();
    if (health.service === "magpie-bili-guard") { runtimeReady = true; break; }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 100));
}
assert.equal(runtimeReady, true);
const env = {
  ...process.env,
  USERPROFILE: home,
  HOME: home,
  APPDATA: path.join(home, "AppData", "Roaming"),
  BILI_GUARD_PORT: String(port),
  BILI_GUARD_TARGET_PORT: String(targetPort),
  BILI_GUARD_STATE_DIR: stateDir,
  BILI_GUARD_DEBUG: "1",
};

try {
  for (let round = 1; round <= 2; round++) {
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "TEST-SESSION" }),
      encoding: "utf8",
      env,
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
    assert.equal(settings.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${port}/bili/http://127.0.0.1:3425`);
    assert.equal(settings.env.DISABLE_AUTO_COMPACT, "1");
    assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, "cheap/model");
    assert.equal(claudeJson.mcpServers.bili.env.BILI_MCP_PROXY, `http://127.0.0.1:${port}`);
    const commands = settings.hooks.SessionStart.flatMap((entry) => entry.hooks).map((hook) => hook.command);
    assert.equal(commands.filter((command) => command.includes("session-start-hook.mjs") && command.includes("--magpie-bili-guard")).length, 1);
    assert.equal(commands.filter((command) => command.includes("claude-native-bootstrap")).length, 0);
    assert.equal(commands.filter((command) => command.includes("bili-subagent-shim")).length, 0);
    assert.ok(commands.includes("node D:/other/hook.mjs"));
    console.log(`PASS S${round} SessionStart round ${round} converges hooks and both Claude pins`);
  }
  console.log("\nALL 2 SESSION-START TESTS PASSED");
} finally {
  if (runtimeChild.exitCode === null) {
    runtimeChild.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => runtimeChild.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    if (runtimeChild.exitCode === null) runtimeChild.kill("SIGKILL");
  }
  upstream.closeAllConnections?.();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
}
