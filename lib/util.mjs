import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const HOME = process.env.USERPROFILE || os.homedir();

export const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

export function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function fp16(value) {
  return sha256Hex(value).slice(0, 16);
}

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  const out = JSON.stringify(value);
  return out === undefined ? "null" : out;
}

export function validPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

export function positiveNumber(value, fallback) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
}

export function findNodeExe() {
  const exe = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    try {
      const candidate = path.join(dir, exe);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  const fallback = process.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/bin/node";
  return fs.existsSync(fallback) ? fallback : "node";
}

export function defaultBiliScript() {
  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "billion-context", "dist", "index.js"));
  }
  candidates.push(path.join(HOME, "AppData", "Roaming", "npm", "node_modules", "billion-context", "dist", "index.js"));
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return candidates[0] || "";
}

export function defaultBiliBootstrap() {
  const candidates = [];
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "billion-context", "dist", "claude-native-bootstrap.js"));
  }
  candidates.push(path.join(HOME, "AppData", "Roaming", "npm", "node_modules", "billion-context", "dist", "claude-native-bootstrap.js"));
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return candidates[0] || "";
}

export function probeTcp(port, host = "127.0.0.1", timeoutMs = 1500) {
  return new Promise((resolve) => {
    let socket;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { socket?.destroy(); } catch {}
      resolve(result);
    };
    try {
      socket = net.createConnection({ host, port });
    } catch {
      resolve("unknown");
      return;
    }
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish("open"));
    socket.once("timeout", () => finish("unknown"));
    socket.once("error", (error) => finish(error?.code === "ECONNREFUSED" ? "refused" : "unknown"));
  });
}

/** Local-loopback JSON probe that deliberately ignores HTTP(S)_PROXY. */
export function requestJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: "GET",
      agent: false,
      timeout: timeoutMs,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = JSON.parse(text); } catch {}
        resolve({
          status: response.statusCode || 0,
          ok: (response.statusCode || 0) >= 200 && (response.statusCode || 0) < 300,
          json,
          text,
        });
      });
      response.once("error", reject);
    });
    request.once("timeout", () => request.destroy(new Error(`local probe timed out after ${timeoutMs}ms`)));
    request.once("error", reject);
    request.end();
  });
}

export function parseArgs(argv) {
  const out = { _: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (index + 1 < argv.length && !argv[index + 1].startsWith("--")) {
      out[arg.slice(2)] = argv[++index];
    } else {
      out[arg.slice(2)] = true;
    }
  }
  return out;
}

export function readBodyStream(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`request body too large (${total} bytes; limit ${maxBytes})`));
        try { stream.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    stream.once("end", () => resolve(Buffer.concat(chunks)));
    stream.once("error", reject);
    stream.once("aborted", () => reject(new Error("client aborted request body")));
  });
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createLogger(logFile) {
  let lastRotateCheck = 0;
  return function logLine(level, message) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const now = Date.now();
      if (now - lastRotateCheck > 60_000) {
        lastRotateCheck = now;
        const stat = fs.existsSync(logFile) ? fs.statSync(logFile) : null;
        if (stat && stat.size > 5 * 1024 * 1024) {
          try { fs.rmSync(`${logFile}.1`, { force: true }); } catch {}
          fs.renameSync(logFile, `${logFile}.1`);
        }
      }
      fs.appendFileSync(logFile, `${new Date().toISOString()} [${level}] ${message}\n`, "utf8");
    } catch {}
  };
}
