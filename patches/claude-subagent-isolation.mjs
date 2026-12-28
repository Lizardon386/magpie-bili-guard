import fs from "node:fs";
import path from "node:path";
import { HOME, fp16, stableJson } from "../lib/util.mjs";

const CONVERSATION_HEADERS = [
  "x-bili-plugin-conversation",
  "x-claude-code-session-id",
  "x-grok-session-id",
  "x-grok-conv-id",
  "x-mavis-session-id",
  "agent-session-id",
  "x-opencode-session-id",
  "x-session-affinity",
  "x-acp-session",
  "x-conversation-id",
  "x-agent-task-id",
  "x-session-id",
  "x-opencode-session",
  "session-id",
  "session_id",
];

function extractSystemTexts(system) {
  if (typeof system === "string") return system.trim() ? [system] : [];
  if (!Array.isArray(system)) return [];
  const out = [];
  for (const block of system) {
    if (typeof block === "string" && block.trim()) out.push(block);
    else if (block && typeof block.text === "string" && block.text.trim()) out.push(block.text);
  }
  return out;
}

function isMainThreadSystem(systemTexts) {
  return systemTexts.some((text) => text.trimStart().startsWith("You are an interactive agent"));
}

export function classifySubagentTurn(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (!Array.isArray(parsed.messages) || parsed.messages.length === 0) return false;
  // Classifier/title/sidecar calls carry no tools and stay on the parent lane.
  if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) return false;
  const systemTexts = extractSystemTexts(parsed.system);
  if (systemTexts.length === 0 || isMainThreadSystem(systemTexts)) return false;
  const claudePrefix = systemTexts[0].trimStart().startsWith("You are Claude Code");
  const hasLaneToken = /bili-lane-token:[0-9a-f]{12}/.test(JSON.stringify(parsed.messages));
  return claudePrefix || hasLaneToken;
}

function findConversationHeader(headers) {
  const pluginMarker = typeof headers["x-bili-plugin"] === "string";
  for (const name of CONVERSATION_HEADERS) {
    if (name === "x-bili-plugin-conversation" && !pluginMarker) continue;
    const value = headers[name];
    if (typeof value === "string" && value.trim()) return { name, value: value.trim() };
  }
  return undefined;
}

function bareToolNames(name) {
  if (typeof name !== "string" || !name) return [];
  const names = new Set([name]);
  if (name.startsWith("mcp__bili__")) names.add(name.slice("mcp__bili__".length));
  const lastSep = name.lastIndexOf("__");
  if (lastSep >= 0 && lastSep + 2 < name.length) names.add(name.slice(lastSep + 2));
  return [...names];
}

function witnessKeyFor(tool, args) {
  return `${tool}\u0000${fp16(stableJson(args ?? {}))}`;
}

/**
 * Critical traffic patch for bili 0.1.219 + Claude Code subagents.
 * It owns only session mapping and tool attribution; HTTP forwarding lives in
 * lib/proxy.mjs, so later traffic fixes do not need to duplicate proxy logic.
 */
export function createClaudeSubagentIsolation({ config, log }) {
  const journalFile = path.join(config.stateDir, "tool-map.journal.jsonl");
  const toolUseMap = new Map();
  const witnessMap = new Map();
  const knownSubagentLanes = new Set();
  const pendingLines = [];
  let flushTimer = null;
  let closed = false;

  const stats = {
    messagesTotal: 0,
    messagesMain: 0,
    messagesSubagent: 0,
    subagentLanes: 0,
    toolCallsTotal: 0,
    toolRoutedByCallId: 0,
    toolRoutedByWitness: 0,
    toolPassthrough: 0,
    observerErrors: 0,
  };

  function flushJournal() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingLines.length === 0) return;
    const chunk = pendingLines.join("");
    pendingLines.length = 0;
    try {
      fs.mkdirSync(config.stateDir, { recursive: true });
      fs.appendFileSync(journalFile, chunk, "utf8");
    } catch (error) {
      log("warn", `tool journal append error: ${error?.message || error}`);
    }
  }

  function appendJournal(value) {
    if (closed) return;
    pendingLines.push(JSON.stringify(value) + "\n");
    if (pendingLines.length >= 64) flushJournal();
    else if (!flushTimer) {
      flushTimer = setTimeout(flushJournal, 250);
      flushTimer.unref?.();
    }
  }

  function recordToolUse(toolUseId, sessionKey, persist = true, at = Date.now()) {
    if (!toolUseId || !sessionKey) return;
    toolUseMap.delete(toolUseId);
    toolUseMap.set(toolUseId, { sessionKey, at });
    while (toolUseMap.size > config.maxToolEntries) {
      const oldest = toolUseMap.keys().next().value;
      if (oldest === undefined) break;
      toolUseMap.delete(oldest);
    }
    if (persist) appendJournal({ t: "u", i: toolUseId, s: sessionKey, a: at });
  }

  function recordWitness(tool, args, sessionKey, persist = true, at = Date.now()) {
    const names = bareToolNames(tool);
    for (const name of names) {
      const key = witnessKeyFor(name, args);
      let sessions = witnessMap.get(key);
      if (!sessions) {
        sessions = new Map();
        witnessMap.set(key, sessions);
      }
      sessions.delete(sessionKey);
      sessions.set(sessionKey, at);
      while (sessions.size > 32) {
        const oldest = sessions.keys().next().value;
        if (oldest === undefined) break;
        sessions.delete(oldest);
      }
    }
    while (witnessMap.size > Math.min(config.maxToolEntries, 50_000)) {
      const oldest = witnessMap.keys().next().value;
      if (oldest === undefined) break;
      witnessMap.delete(oldest);
    }
    if (persist && names.length > 0) {
      appendJournal({ t: "w", n: names[0], k: fp16(stableJson(args ?? {})), s: sessionKey, a: at });
    }
  }

  function compactSnapshotLines() {
    const rows = [];
    const now = Date.now();
    for (const [id, value] of toolUseMap) {
      rows.push(JSON.stringify({ t: "u", i: id, s: value.sessionKey, a: value.at }));
    }
    for (const [key, sessions] of witnessMap) {
      const [name, hash] = key.split("\u0000");
      for (const [sessionKey, at] of sessions) {
        if (now - at <= config.witnessTtlMs) {
          rows.push(JSON.stringify({ t: "w", n: name, k: hash, s: sessionKey, a: at }));
        }
      }
    }
    return rows.length ? rows.join("\n") + "\n" : "";
  }

  function compactJournalIfNeeded() {
    try {
      flushJournal();
      const stat = fs.existsSync(journalFile) ? fs.statSync(journalFile) : null;
      if (stat && stat.size > 16 * 1024 * 1024) {
        const tmp = `${journalFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, compactSnapshotLines(), "utf8");
        fs.renameSync(tmp, journalFile);
      }
    } catch (error) {
      log("warn", `tool journal compact error: ${error?.message || error}`);
    }
  }

  // One-way, non-destructive migration from the previous standalone shim.
  try {
    fs.mkdirSync(config.stateDir, { recursive: true });
    const legacyJournal = path.join(HOME, ".local", "state", "bili-subagent-shim", "tool-map.journal.jsonl");
    const defaultStateDir = path.join(HOME, ".cache", "magpie", "bili-guard");
    if (path.resolve(config.stateDir) === path.resolve(defaultStateDir)
      && !fs.existsSync(journalFile) && fs.existsSync(legacyJournal)) {
      fs.copyFileSync(legacyJournal, journalFile);
      log("info", "imported legacy bili-subagent-shim tool journal");
    }
    if (fs.existsSync(journalFile)) {
      const cutoff = Date.now() - config.witnessTtlMs;
      for (const line of fs.readFileSync(journalFile, "utf8").split("\n")) {
        if (!line) continue;
        try {
          const item = JSON.parse(line);
          if (item.t === "u" && typeof item.i === "string" && typeof item.s === "string") {
            recordToolUse(item.i, item.s, false, Number(item.a) || Date.now());
          } else if (item.t === "w" && typeof item.n === "string" && typeof item.k === "string"
            && typeof item.s === "string" && Number(item.a) > cutoff) {
            const key = `${item.n}\u0000${item.k}`;
            let sessions = witnessMap.get(key);
            if (!sessions) {
              sessions = new Map();
              witnessMap.set(key, sessions);
            }
            sessions.set(item.s, Number(item.a));
          }
        } catch {}
      }
    }
    fs.writeFileSync(journalFile, compactSnapshotLines(), "utf8");
  } catch (error) {
    log("warn", `tool journal restore error: ${error?.message || error}`);
  }

  const compactTimer = setInterval(compactJournalIfNeeded, 5 * 60 * 1000);
  compactTimer.unref?.();

  function mapMessage(ctx) {
    stats.messagesTotal++;
    let parsed;
    try {
      parsed = JSON.parse(ctx.body.toString("utf8"));
    } catch {
      stats.messagesMain++;
      ctx.state.effectiveSessionKey = findConversationHeader(ctx.headers)?.value || "";
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      stats.messagesMain++;
      return;
    }

    const header = findConversationHeader(ctx.headers);
    const parentId = header?.value
      || (typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key.trim()
        ? parsed.prompt_cache_key.trim()
        : "anon");
    if (!classifySubagentTurn(parsed)) {
      stats.messagesMain++;
      ctx.state.effectiveSessionKey = parentId;
      return;
    }

    const firstUser = parsed.messages.find((message) => message && message.role === "user");
    const seed = firstUser
      ? JSON.stringify(firstUser.content)
      : JSON.stringify(parsed.messages[0].content ?? "");
    const sessionKey = `${parentId}|sub:${fp16(seed)}`;
    const pluginMarker = typeof ctx.headers["x-bili-plugin"] === "string";
    for (const name of CONVERSATION_HEADERS) {
      if (name === "x-bili-plugin-conversation" && !pluginMarker) continue;
      if (typeof ctx.headers[name] === "string" && ctx.headers[name].trim()) {
        ctx.headers[name] = sessionKey;
      }
    }
    if (typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key.trim()) {
      parsed.prompt_cache_key = sessionKey;
    }
    if (typeof parsed.session_id === "string" && parsed.session_id.trim()) {
      parsed.session_id = sessionKey;
    }
    ctx.body = Buffer.from(JSON.stringify(parsed), "utf8");
    ctx.state.effectiveSessionKey = sessionKey;
    ctx.state.parentSessionKey = parentId;
    ctx.state.subagentLane = true;
    stats.messagesSubagent++;
    if (!knownSubagentLanes.has(sessionKey)) {
      knownSubagentLanes.add(sessionKey);
      stats.subagentLanes++;
      log("info", `subagent lane isolated: parent=${parentId} lane=${sessionKey} model=${parsed.model} msgs=${parsed.messages.length}`);
    }
  }

  function routePluginTool(ctx) {
    stats.toolCallsTotal++;
    let body;
    try {
      body = JSON.parse(ctx.body.toString("utf8"));
    } catch {
      stats.toolPassthrough++;
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      stats.toolPassthrough++;
      return;
    }
    const tool = typeof body.tool === "string" ? body.tool : "";
    const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId.trim() : "";
    let targetKey;
    let routedBy = "";
    if (toolCallId) {
      const hit = toolUseMap.get(toolCallId);
      if (hit) {
        targetKey = hit.sessionKey;
        routedBy = "toolCallId";
      }
    }
    if (!targetKey && tool) {
      const sessions = witnessMap.get(witnessKeyFor(tool, body.args ?? {}));
      if (sessions) {
        const now = Date.now();
        const live = [];
        for (const [sessionKey, at] of sessions) {
          if (now - at <= config.witnessTtlMs) live.push(sessionKey);
        }
        const unique = [...new Set(live)];
        if (unique.length === 1) {
          targetKey = unique[0];
          routedBy = "witness";
        }
      }
    }
    if (!targetKey) {
      stats.toolPassthrough++;
      log("info", `plugin tool tool=${tool || "?"} action=passthrough`);
      return;
    }

    body.conversationId = targetKey;
    // The persistent mapping above is more authoritative than bili's 1024-entry,
    // ten-minute in-memory table; remove weaker hints after resolving the caller.
    delete body.toolCallId;
    delete body.nativeCaller;
    ctx.body = Buffer.from(JSON.stringify(body), "utf8");
    if (routedBy === "toolCallId") stats.toolRoutedByCallId++;
    else stats.toolRoutedByWitness++;
    log("info", `plugin tool tool=${tool || "?"} action=${routedBy} lane=${targetKey}`);
  }

  function createSseObserver(sessionKey) {
    let lineBuffer = "";
    const toolBlocks = new Map();
    const handleLine = (rawLine) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trimStart();
      if (!data || data === "[DONE]") return;
      if (!data.includes('"content_block_') && !data.includes('"message_stop"')) return;
      let event;
      try { event = JSON.parse(data); } catch { return; }
      if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
        const index = typeof event.index === "number" ? event.index : toolBlocks.size;
        const id = typeof event.content_block.id === "string" ? event.content_block.id : "";
        const name = typeof event.content_block.name === "string" ? event.content_block.name : "";
        toolBlocks.set(index, { id, name, jsonBuffer: "", initialInput: event.content_block.input });
        if (id) recordToolUse(id, sessionKey);
      } else if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
        const block = toolBlocks.get(event.index);
        if (block && typeof event.delta.partial_json === "string" && block.jsonBuffer.length < 4 * 1024 * 1024) {
          block.jsonBuffer += event.delta.partial_json;
        }
      } else if (event.type === "content_block_stop") {
        const block = toolBlocks.get(event.index);
        if (block?.name) {
          let args = block.initialInput ?? {};
          if (block.jsonBuffer.trim()) {
            try { args = JSON.parse(block.jsonBuffer); } catch { args = {}; }
          }
          recordWitness(block.name, args, sessionKey);
          toolBlocks.delete(event.index);
        }
      }
    };
    return {
      push(chunk) {
        if (lineBuffer.length + chunk.length > 8 * 1024 * 1024) {
          const lastNewline = chunk.lastIndexOf(0x0a);
          lineBuffer = lastNewline === -1 ? "" : chunk.subarray(lastNewline + 1).toString("utf8");
          return;
        }
        lineBuffer += chunk.toString("utf8");
        let newline;
        while ((newline = lineBuffer.indexOf("\n")) !== -1) {
          const line = lineBuffer.slice(0, newline);
          lineBuffer = lineBuffer.slice(newline + 1);
          handleLine(line);
        }
      },
      end() {
        if (lineBuffer.trim()) handleLine(lineBuffer);
        lineBuffer = "";
        toolBlocks.clear();
      },
    };
  }

  return {
    id: "claude-subagent-isolation",
    version: 1,
    critical: true,
    match(ctx) {
      return config.patches.claudeSubagentIsolation && ctx.method === "POST" && (
        ctx.pathOnly.endsWith("/v1/messages") || ctx.pathOnly === "/__bili/plugin/tool"
      );
    },
    async beforeRequest(ctx) {
      if (ctx.pathOnly.endsWith("/v1/messages")) mapMessage(ctx);
      else routePluginTool(ctx);
    },
    observeSse(ctx) {
      const sessionKey = ctx.state.effectiveSessionKey;
      return sessionKey ? createSseObserver(sessionKey) : undefined;
    },
    observeJson(ctx, body) {
      const sessionKey = ctx.state.effectiveSessionKey;
      if (!sessionKey) return;
      let json;
      try { json = JSON.parse(body.toString("utf8")); } catch { return; }
      if (!Array.isArray(json?.content)) return;
      for (const block of json.content) {
        if (block?.type !== "tool_use") continue;
        if (typeof block.id === "string" && block.id) recordToolUse(block.id, sessionKey);
        if (typeof block.name === "string" && block.name) recordWitness(block.name, block.input ?? {}, sessionKey);
      }
    },
    getStatus() {
      return {
        stats: { ...stats },
        toolUseMapSize: toolUseMap.size,
        witnessMapSize: witnessMap.size,
        knownLaneCount: knownSubagentLanes.size,
      };
    },
    close() {
      closed = true;
      clearInterval(compactTimer);
      flushJournal();
      try { fs.writeFileSync(path.join(config.stateDir, "tool-map.snapshot.jsonl"), compactSnapshotLines(), "utf8"); } catch {}
    },
  };
}
