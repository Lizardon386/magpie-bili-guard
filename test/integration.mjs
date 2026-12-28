import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const RUNTIME_EXE = process.env.BILI_GUARD_TEST_EXE || process.execPath;

function listenOnFreePort(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function getFreePort() {
  const s = net.createServer();
  const port = await listenOnFreePort(s);
  await new Promise((r) => s.close(r));
  return port;
}

function startMockBili() {
  const receivedMessages = [];
  const receivedTools = [];
  const abortSignals = [];
  let slowAbortResolve = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const pathOnly = (req.url || "").split("?")[0];
      if (req.method === "GET" && pathOnly === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "mock-bili" }));
        return;
      }
      if (req.method === "POST" && pathOnly.endsWith("/v1/messages")) {
        const body = JSON.parse(raw || "{}");
        receivedMessages.push({
          url: req.url,
          sessionHeader: req.headers["x-session-id"],
          sessionIdHeader: req.headers["session-id"],
          model: body.model,
        });
        const mode = String(req.headers["x-mock-resp-mode"] || "sse-tool");
        const toolId = String(req.headers["x-mock-tool-id"] || "tool_default");
        const toolName = String(req.headers["x-mock-tool-name"] || "mcp__bili__compress");
        const toolArgs = String(req.headers["x-mock-tool-args"] || "{}");

        if (mode === "json-tool") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            id: "msg_mock",
            type: "message",
            role: "assistant",
            content: [{ type: "tool_use", id: toolId, name: toolName, input: JSON.parse(toolArgs) }],
            stop_reason: "tool_use",
          }));
          return;
        }

        if (mode === "sse-hold") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolId, name: toolName, input: {} } })}\n\n`);
          const timer = setTimeout(() => { if (!res.writableEnded) res.end(); }, 15000);
          req.socket.once("close", () => {
            clearTimeout(timer);
            if (slowAbortResolve) slowAbortResolve();
          });
          res.on("close", () => clearTimeout(timer));
          return;
        }

        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_mock", model: body.model } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolId, name: toolName, input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: toolArgs.slice(0, 3) } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: toolArgs.slice(3) } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ];
        if (mode === "sse-fragmented") {
          const all = events.join("");
          let off = 0;
          const step = () => {
            if (res.writableEnded || res.destroyed) return;
            if (off >= all.length) { res.end(); return; }
            res.write(all.slice(off, off + 7));
            off += 7;
            setTimeout(step, 5);
          };
          step();
        } else {
          res.end(events.join(""));
        }
        return;
      }
      if (req.method === "POST" && pathOnly === "/__bili/plugin/tool") {
        const body = JSON.parse(raw || "{}");
        receivedTools.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: "mock ok", tool: body.tool, conversationId: body.conversationId }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  return { server, receivedMessages, receivedTools, abortSignals, onSlowAbort: (fn) => { slowAbortResolve = fn; } };
}

function httpJson(url, method, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = payload !== undefined ? Buffer.from(JSON.stringify(payload)) : null;
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        "content-type": "application/json",
        ...(data ? { "content-length": data.length } : {}),
        ...headers,
      },
      timeout: 15000,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    req.end(data || undefined);
  });
}

function rawRequest(url, method, bodyBuf, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: { "content-length": bodyBuf.length, ...headers },
      timeout: 20000,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(bodyBuf);
  });
}

async function spawnShim(port, targetPort, stateDir) {
  const child = spawn(RUNTIME_EXE, [
    CLI_PATH, "start", "--port", String(port), "--target-port", String(targetPort), "--state-dir", stateDir,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c.toString(); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`guard runtime exited early (${child.exitCode}): ${stderr}`);
    try {
      const r = await httpJson(base + "/__bili-guard/health", "GET");
      if (r.status === 200 && r.json?.ok && r.json?.service === "magpie-bili-guard") return { child, base };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("guard runtime did not become ready: " + stderr);
}

async function stopShim(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    new Promise((r) => setTimeout(r, 2000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

const MAIN_SYS = ["You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.", "You are an interactive agent that helps users according to your \"Output Style\"."];
const SUBA_SYS = ["You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.", "You are an agent for Claude Code, Anthropic's official CLI for Claude. Given the user's message, you should use the tools available to complete the task."];
const GUIDE_SYS = ["You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.", "You are the Claude guide agent. Your primary responsibility is helping users."];
const TOOLS = [{ name: "Read", description: "read", input_schema: { type: "object", properties: {} } }];
const MSGS_PATH = "/bili/http://127.0.0.1:3425/v1/messages";

const results = [];
async function check(name, fn) {
  await fn();
  results.push(name);
  console.log("PASS", name);
}

const mock = startMockBili();
const mockPort = await listenOnFreePort(mock.server);
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-shim-test-"));
const shimPort = await getFreePort();
let shimHandle = await spawnShim(shimPort, mockPort, stateDir);
let base = shimHandle.base;

try {
  await check("T1 health passthrough and requestTimeout disabled", async () => {
    const h = await httpJson(base + "/health", "GET");
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    const st = await httpJson(base + "/__shim/status", "GET");
    assert.equal(st.json.requestTimeoutDisabled, true);
  });

  let keyA = "", keyB = "", keyC = "";

  await check("T2 main thread keeps original session header and records tool_use", async () => {
    const r = await httpJson(base + MSGS_PATH, "POST", { model: "main-model", system: MAIN_SYS, tools: TOOLS, messages: [{ role: "user", content: "hello main" }] }, {
      "x-session-id": "MAIN-1",
      "x-mock-tool-id": "tool_main_1",
      "x-mock-tool-name": "mcp__bili__compress",
      "x-mock-tool-args": JSON.stringify({ ranges: ["m00010..m00020"] }),
    });
    assert.equal(r.status, 200);
    assert.equal(mock.receivedMessages.at(-1).sessionHeader, "MAIN-1");
  });

  await check("T3 subagent A turn 1 derives isolated |sub: session key", async () => {
    const r = await httpJson(base + MSGS_PATH, "POST", { model: "sub-model", system: SUBA_SYS, tools: TOOLS, messages: [{ role: "user", content: "Task A unique prompt" }] }, {
      "x-session-id": "MAIN-1",
      "x-mock-tool-id": "tool_subA_1",
      "x-mock-tool-name": "mcp__bili__compress",
      "x-mock-tool-args": JSON.stringify({ ranges: ["m00001..m00005"] }),
    });
    assert.equal(r.status, 200);
    keyA = mock.receivedMessages.at(-1).sessionHeader;
    assert.ok(keyA.startsWith("MAIN-1|sub:"), "got: " + keyA);
    assert.notEqual(keyA, "MAIN-1");
  });

  await check("T4 subagent A turn 2 without lane token keeps SAME derived key", async () => {
    await httpJson(base + MSGS_PATH, "POST", {
      model: "sub-model",
      system: SUBA_SYS,
      tools: TOOLS,
      messages: [
        { role: "user", content: "Task A unique prompt" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file: "a" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] },
      ],
    }, { "x-session-id": "MAIN-1" });
    assert.equal(mock.receivedMessages.at(-1).sessionHeader, keyA);
  });

  await check("T5 parallel subagent B (claude-code-guide persona) gets its own distinct stable key", async () => {
    await httpJson(base + MSGS_PATH, "POST", { model: "sub-model", system: GUIDE_SYS, tools: TOOLS, messages: [{ role: "user", content: "Task B other prompt" }] }, { "x-session-id": "MAIN-1" });
    keyB = mock.receivedMessages.at(-1).sessionHeader;
    assert.ok(keyB.startsWith("MAIN-1|sub:") && keyB !== keyA);
    await httpJson(base + MSGS_PATH, "POST", { model: "sub-model", system: GUIDE_SYS, tools: TOOLS, messages: [{ role: "user", content: "Task B other prompt" }, { role: "assistant", content: "working" }] }, { "x-session-id": "MAIN-1" });
    assert.equal(mock.receivedMessages.at(-1).sessionHeader, keyB);
  });

  await check("T6 tool-less sidecar/classifier requests stay on parent session", async () => {
    await httpJson(base + MSGS_PATH, "POST", { model: "sub-model", system: ["You are a safety classifier"], tools: [], messages: [{ role: "system", content: "classify" }, { role: "user", content: "ls" }] }, { "x-session-id": "MAIN-1" });
    assert.equal(mock.receivedMessages.at(-1).sessionHeader, "MAIN-1");
  });

  await check("T7 MCP compress with toolCallId from subagent A routes to lane A (not main)", async () => {
    await httpJson(base + "/__bili/plugin/tool", "POST", {
      conversationId: "MAIN-1", tool: "compress", args: { ranges: ["m00001..m00005"] }, toolCallId: "tool_subA_1",
    });
    assert.equal(mock.receivedTools.at(-1).conversationId, keyA);
    assert.equal(mock.receivedTools.at(-1).toolCallId, undefined);
  });

  await check("T8 MCP compress with toolCallId from main routes to main", async () => {
    await httpJson(base + "/__bili/plugin/tool", "POST", {
      conversationId: "MAIN-1", tool: "compress", args: { ranges: ["m00010..m00020"] }, toolCallId: "tool_main_1",
    });
    assert.equal(mock.receivedTools.at(-1).conversationId, "MAIN-1");
  });

  await check("T9 MCP compress without toolCallId falls back to unique witness lane", async () => {
    await httpJson(base + "/__bili/plugin/tool", "POST", {
      conversationId: "MAIN-1", tool: "compress", args: { ranges: ["m00001..m00005"] },
    });
    assert.equal(mock.receivedTools.at(-1).conversationId, keyA);
  });

  await check("T10 fragmented SSE chunks parsed correctly for new lane C + non-stream JSON too", async () => {
    await rawRequest(base + MSGS_PATH, "POST", Buffer.from(JSON.stringify({ model: "sub-model", system: SUBA_SYS, tools: TOOLS, messages: [{ role: "user", content: "Task C fragmented prompt" }] })), {
      "content-type": "application/json",
      "x-session-id": "MAIN-1",
      "x-mock-resp-mode": "sse-fragmented",
      "x-mock-tool-id": "tool_subC_1",
      "x-mock-tool-args": JSON.stringify({ ranges: ["m00002..m00009"] }),
    });
    keyC = mock.receivedMessages.at(-1).sessionHeader;
    assert.ok(keyC.startsWith("MAIN-1|sub:") && keyC !== keyA && keyC !== keyB);

    await httpJson(base + "/__bili/plugin/tool", "POST", { conversationId: "MAIN-1", tool: "compress", args: {}, toolCallId: "tool_subC_1" });
    assert.equal(mock.receivedTools.at(-1).conversationId, keyC);

    // JSON non-stream response
    await httpJson(base + MSGS_PATH, "POST", { model: "sub-model", system: GUIDE_SYS, tools: TOOLS, messages: [{ role: "user", content: "Task B other prompt" }] }, {
      "x-session-id": "MAIN-1", "x-mock-resp-mode": "json-tool", "x-mock-tool-id": "tool_json_1", "x-mock-tool-args": "{}",
    });
    await httpJson(base + "/__bili/plugin/tool", "POST", { conversationId: "MAIN-1", tool: "acp_status", args: {}, toolCallId: "tool_json_1" });
    assert.equal(mock.receivedTools.at(-1).conversationId, keyB);
  });

  await check("T11 tool routing survives shim process restart (journal persistence)", async () => {
    await stopShim(shimHandle.child);
    shimHandle = await spawnShim(shimPort, mockPort, stateDir);
    base = shimHandle.base;
    await httpJson(base + "/__bili/plugin/tool", "POST", { conversationId: "MAIN-1", tool: "compress", args: { ranges: ["m00001..m00005"] }, toolCallId: "tool_subA_1" });
    assert.equal(mock.receivedTools.at(-1).conversationId, keyA);
  });

  await check("T12 client abort mid-stream propagates to upstream bili socket", async () => {
    const aborted = new Promise((r) => mock.onSlowAbort(r));
    const body = Buffer.from(JSON.stringify({ model: "sub-model", system: SUBA_SYS, tools: TOOLS, messages: [{ role: "user", content: "Task A unique prompt" }] }));
    await new Promise((resolve, reject) => {
      const u = new URL(base + MSGS_PATH);
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": body.length, "x-session-id": "MAIN-1", "x-mock-resp-mode": "sse-hold" } }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => resolve());
      req.end(body);
    });
    await Promise.race([
      aborted,
      new Promise((_, rej) => setTimeout(() => rej(new Error("upstream did not observe client abort within 3s")), 3000)),
    ]);
  });

  console.log(`\nALL ${results.length} TESTS PASSED`);
} finally {
  await stopShim(shimHandle?.child);
  mock.server.close();
  try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch {}
}
