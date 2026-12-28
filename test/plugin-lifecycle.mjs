import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startPluginRuntime, createRuntime } from "../lib/runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX_URL = pathToFileURL(path.join(ROOT, "index.mjs")).href;
const CLI = path.join(ROOT, "cli.mjs");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function health(port) {
  const response = await fetch(`http://127.0.0.1:${port}/__bili-guard/health`);
  return response.json();
}

const upstream = http.createServer((req, res) => {
  if (req.url === "/__bili/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  if (req.method === "POST" && req.url.endsWith("/v1/messages")) {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "message_start", message: { id: "reload-test" } })}\n\n`);
      setTimeout(() => {
        if (!res.destroyed) {
          res.write(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
          res.end();
        }
      }, 500);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
const upstreamPort = await new Promise((resolve) => upstream.listen(0, "127.0.0.1", () => resolve(upstream.address().port)));
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-guard-reload-test-"));
const port = await freePort();
const options = { port, targetPort: upstreamPort, stateDir, watchdogEnabled: false };
let runtime;

try {
  const [first, second, third] = await Promise.all([
    startPluginRuntime(options),
    startPluginRuntime(options),
    startPluginRuntime(options),
  ]);
  runtime = first;
  assert.equal(first.runtimeId, second.runtimeId);
  assert.equal(first.runtimeId, third.runtimeId);
  assert.equal((await health(port)).runtimeId, first.runtimeId);
  console.log("PASS L1 concurrent plugin starts share one runtime");

  const controller = new AbortController();
  const streamResponse = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-id": "RELOAD-MAIN" },
    body: JSON.stringify({
      model: "test",
      system: ["You are Claude Code", "You are an interactive agent"],
      tools: [{ name: "Read" }],
      messages: [{ role: "user", content: "hold across reload" }],
    }),
    signal: controller.signal,
  });
  const reader = streamResponse.body.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);

  const moduleA = await import(`${INDEX_URL}?reload=A`);
  const moduleB = await import(`${INDEX_URL}?reload=B`);
  await moduleA.BiliGuard({}, options);
  await moduleB.BiliGuard({}, options);
  assert.equal((await health(port)).runtimeId, first.runtimeId);
  let remainder = "";
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    remainder += Buffer.from(next.value).toString("utf8");
  }
  assert.ok(remainder.includes("message_stop"));
  console.log("PASS L2 module hot reload preserves listener and active SSE stream");

  await startPluginRuntime({ ...options, claudeSubagentIsolation: false });
  const passthrough = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-session-id": "RELOAD-MAIN" },
    body: JSON.stringify({
      model: "sub",
      system: ["You are Claude Code", "You are an agent for Claude Code"],
      tools: [{ name: "Read" }],
      messages: [{ role: "user", content: "disabled patch" }],
    }),
  });
  await passthrough.arrayBuffer();
  assert.equal((await health(port)).runtimeId, first.runtimeId);
  console.log("PASS L3 in-place reconfiguration does not replace runtime");

  await runtime.close();
  await assert.rejects(() => fetch(`http://127.0.0.1:${port}/__bili-guard/health`));
  console.log("PASS L4 runtime close releases listener");

  const external = await createRuntime(options, { mode: "standalone" });
  const adopted = await startPluginRuntime(options);
  assert.equal(adopted.external, true);
  assert.equal(adopted.runtimeId, external.runtimeId);
  assert.equal((await health(port)).mode, "standalone");
  await adopted.close();
  assert.equal((await health(port)).runtimeId, external.runtimeId);
  await external.close();
  console.log("PASS L5 plugin adopts healthy standalone runtime without duplicate listener");

  const foreign = http.createServer((req, res) => res.end("foreign"));
  const foreignPort = await freePort();
  await new Promise((resolve) => foreign.listen(foreignPort, "127.0.0.1", resolve));
  const ensure = spawnSync(process.execPath, [CLI, "ensure", "--port", String(foreignPort)], { encoding: "utf8", timeout: 10000 });
  assert.notEqual(ensure.status, 0);
  const foreignResponse = await fetch(`http://127.0.0.1:${foreignPort}/`);
  assert.equal(await foreignResponse.text(), "foreign");
  await new Promise((resolve) => foreign.close(resolve));
  console.log("PASS L6 ensure refuses to kill or replace a foreign port owner");

  console.log("\nALL 6 LIFECYCLE TESTS PASSED");
} finally {
  try { await runtime?.close(); } catch {}
  upstream.closeAllConnections?.();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(stateDir, { recursive: true, force: true });
}
