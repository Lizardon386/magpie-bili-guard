import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { BiliWatchdog } from "../lib/watchdog.mjs";
import { probeTcp } from "../lib/util.mjs";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-guard-watchdog-test-"));
const mockScript = path.join(stateDir, "mock-bili.mjs");
fs.writeFileSync(mockScript, `
import http from "node:http";
const args = process.argv;
const port = Number(args[args.indexOf("--port") + 1]);
const server = http.createServer((req, res) => res.end("ok"));
server.listen(port, "127.0.0.1");
`, "utf8");
const port = await freePort();
const config = {
  ports: [port],
  intervalMs: 60_000,
  graceFails: 1,
  cooldownMs: 1000,
  healTimeoutMs: 5000,
  biliScript: mockScript,
  nodeExe: process.execPath,
  watchdogEnabled: true,
  statusFile: path.join(stateDir, "status.json"),
};
const watchdog = new BiliWatchdog({
  getConfig: () => config,
  log: () => {},
  getRuntimeStatus: () => ({ test: true }),
});
let childPid;

try {
  assert.equal(await probeTcp(port), "refused");
  await watchdog.tick();
  assert.equal(await probeTcp(port), "open");
  const state = watchdog.getStatus().ports[String(port)];
  assert.equal(state.lastHealOk, true);
  assert.equal(state.healCount, 1);
  childPid = state.lastSpawnPid;
  assert.ok(childPid > 0);
  await watchdog.tick();
  assert.equal(watchdog.getStatus().ports[String(port)].healCount, 1);
  assert.ok(fs.existsSync(config.statusFile));
  console.log("PASS W1 refused port heals once and healthy probe does not duplicate spawn");
  console.log("\nALL 1 WATCHDOG TEST PASSED");
} finally {
  watchdog.close();
  if (childPid) {
    try { process.kill(childPid, "SIGTERM"); } catch {}
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
}
