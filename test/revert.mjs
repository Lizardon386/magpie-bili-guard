import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-guard-revert-home-"));
const stateDir = path.join(home, "state");
fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
const settingsPath = path.join(home, ".claude", "settings.json");
const claudeJsonPath = path.join(home, ".claude.json");
const guardOrigin = `http://127.0.0.1:${port}`;
const biliOrigin = `http://127.0.0.1:${targetPort}`;
fs.writeFileSync(settingsPath, JSON.stringify({
  env: { ANTHROPIC_BASE_URL: `${guardOrigin}/bili/http://127.0.0.1:3425` },
  hooks: { SessionStart: [
    { hooks: [{ type: "command", command: `node ${ROOT.replace(/\\/g, "/")}/session-start-hook.mjs --magpie-bili-guard` }] },
    { hooks: [{ type: "command", command: "node D:/other/hook.mjs" }] },
  ] },
}, null, 2));
fs.writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { bili: { env: { BILI_MCP_PROXY: guardOrigin } } } }));

const child = spawn(process.execPath, [
  path.join(ROOT, "cli.mjs"), "start",
  "--port", String(port), "--target-port", String(targetPort), "--state-dir", stateDir,
], { stdio: ["ignore", "pipe", "pipe"] });

try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      const health = await (await fetch(`${guardOrigin}/__bili-guard/health`)).json();
      if (health.service === "magpie-bili-guard") { ready = true; break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(ready, true);
  const result = spawnSync(process.execPath, [path.join(ROOT, "revert.mjs")], {
    encoding: "utf8",
    timeout: 15000,
    env: {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      BILI_GUARD_PORT: String(port),
      BILI_GUARD_TARGET_PORT: String(targetPort),
      BILI_GUARD_STATE_DIR: stateDir,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, "utf8"));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, `${biliOrigin}/bili/http://127.0.0.1:3425`);
  assert.equal(claudeJson.mcpServers.bili.env.BILI_MCP_PROXY, biliOrigin);
  const commands = settings.hooks.SessionStart.flatMap((entry) => entry.hooks).map((hook) => hook.command);
  assert.equal(commands.some((command) => command.includes("magpie-bili-guard")), false);
  assert.ok(commands.includes("node D:/other/hook.mjs"));
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  assert.notEqual(child.exitCode, null);
  console.log("PASS R1 revert restores direct bili pins and stops only identified guard runtime");
  console.log("\nALL 1 REVERT TEST PASSED");
} finally {
  if (child.exitCode === null) child.kill("SIGKILL");
  upstream.closeAllConnections?.();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
}
