// magpie-bili-guard
// Packaged as an OpenCode-style plugin (Magpie's persistent Bun plugin-host),
// NOT a gateway middleware (those run in Go's moejs without timers/process).
// It registers no provider and touches no request body; it only runs a
// background TCP watchdog that restarts a stopped bili proxy lane port.

import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"

const HOME = process.env.USERPROFILE || os.homedir()
const BILI_STATE_DIR = process.env.BILI_STATE_DIR || path.join(HOME, ".local", "state", "billion-context")
const DEFAULT_STATUS_FILE = path.join(HOME, ".cache", "magpie", "bili-guard", "status.json")
const GUARD_KEY = Symbol.for("magpie-bili-guard.watchdog")

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return undefined }
}

function defaultBiliScript() {
  const candidates = []
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "billion-context", "dist", "index.js"))
  candidates.push(path.join(HOME, "AppData", "Roaming", "npm", "node_modules", "billion-context", "dist", "index.js"))
  for (const c of candidates) if (fs.existsSync(c)) return c
  return candidates[0] || ""
}

function findNodeExe() {
  const exe = process.platform === "win32" ? "node.exe" : "node"
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean)
  for (const d of dirs) {
    try {
      const p = path.join(d, exe)
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p
    } catch {}
  }
  const fallback = process.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/bin/node"
  return fs.existsSync(fallback) ? fallback : "node"
}

function probeTcp(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false
    let sock = null
    const finish = (result) => {
      if (done) return
      done = true
      try { sock?.destroy() } catch {}
      resolve(result)
    }
    try {
      sock = net.createConnection({ host: "127.0.0.1", port })
    } catch {
      return resolve("unknown")
    }
    sock.setTimeout(timeoutMs)
    sock.once("connect", () => finish("open"))
    sock.once("timeout", () => finish("unknown"))
    sock.once("error", (err) => finish(err?.code === "ECONNREFUSED" ? "refused" : "unknown"))
  })
}

let latestOptions = {}

function loadConfig() {
  const envCfg = (process.env.BILI_GUARD_CONFIG && readJsonSafe(process.env.BILI_GUARD_CONFIG)) || {}
  const merged = { ...envCfg, ...latestOptions }
  let ports = []
  if (Array.isArray(merged.ports)) {
    ports = merged.ports.map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536)
  }
  if (ports.length === 0) {
    const zone = readJsonSafe(path.join(BILI_STATE_DIR, "port-zone.json"))
    const claudePort = Number(zone?.lanes?.claude)
    ports = [Number.isInteger(claudePort) && claudePort > 0 ? claudePort : 18789]
  }
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  return {
    ports: [...new Set(ports)],
    intervalMs: num(merged.intervalMs, 10_000),
    graceFails: Math.max(1, Math.round(num(merged.graceFails, 2))),
    cooldownMs: num(merged.cooldownMs, 60_000),
    healTimeoutMs: num(merged.healTimeoutMs, 20_000),
    statusFile: merged.statusFile || process.env.BILI_GUARD_STATUS_FILE || DEFAULT_STATUS_FILE,
    biliScript: merged.biliScript || process.env.BILI_GUARD_BILI_SCRIPT || defaultBiliScript(),
    nodeExe: merged.nodeExe || process.env.BILI_GUARD_NODE || findNodeExe(),
  }
}

function startWatchdog(initialOptions) {
  if (initialOptions && Object.keys(initialOptions).length) latestOptions = initialOptions
  if (globalThis[GUARD_KEY]) return
  const state = { startedAt: new Date().toISOString(), lastTickAt: "", ports: {} }
  const failCounts = new Map()
  const lastAttempt = new Map()
  const healing = new Set()

  const saveStatus = (cfg) => {
    try {
      const dir = path.dirname(cfg.statusFile)
      fs.mkdirSync(dir, { recursive: true })
      const portsSummary = {}
      for (const p of cfg.ports) portsSummary[String(p)] = state.ports[String(p)] || {}
      fs.writeFileSync(cfg.statusFile, JSON.stringify({
        startedAt: state.startedAt,
        lastTickAt: state.lastTickAt,
        config: { ports: cfg.ports, intervalMs: cfg.intervalMs, graceFails: cfg.graceFails },
        ports: portsSummary,
      }, null, 2), "utf8")
    } catch {}
  }

  async function healPort(port, cfg) {
    healing.add(port)
    lastAttempt.set(port, Date.now())
    const st = (state.ports[String(port)] ||= {})
    st.healAttempts = (st.healAttempts || 0) + 1
    st.lastHealAt = new Date().toISOString()
    st.lastHealOk = null
    try {
      if (!cfg.biliScript || !fs.existsSync(cfg.biliScript)) {
        st.lastHealOk = false
        st.lastHealNote = "bili script not found: " + (cfg.biliScript || "(empty)")
        return
      }
      if (globalThis.Bun?.spawn) {
        const proc = globalThis.Bun.spawn([cfg.nodeExe, cfg.biliScript, "start", "--port", String(port)], {
          cwd: HOME,
          stdio: ["ignore", "ignore", "ignore"],
          detached: true,
          windowsHide: true,
        })
        proc.unref?.()
        st.lastSpawnPid = proc.pid
      } else {
        const child = spawn(cfg.nodeExe, [cfg.biliScript, "start", "--port", String(port)], {
          cwd: HOME, stdio: "ignore", detached: true, windowsHide: true,
        })
        child.unref()
        st.lastSpawnPid = child.pid
      }

      const deadline = Date.now() + cfg.healTimeoutMs
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000))
        if ((await probeTcp(port)) === "open") {
          st.lastHealOk = true
          st.healCount = (st.healCount || 0) + 1
          st.lastHealNote = "port listening again"
          failCounts.set(port, 0)
          return
        }
      }
      st.lastHealOk = false
      st.lastHealNote = "spawned but port not listening within timeout"
    } catch (err) {
      st.lastHealOk = false
      st.lastHealNote = "heal error: " + String(err?.message || err).slice(0, 200)
    } finally {
      healing.delete(port)
    }
  }

  async function tick() {
    const cfg = loadConfig()
    state.lastTickAt = new Date().toISOString()
    for (const port of cfg.ports) {
      const key = String(port)
      const st = (state.ports[key] ||= {})
      st.port = port
      if (healing.has(port)) { st.healing = true; continue }
      st.healing = false
      const r = await probeTcp(port)
      st.lastProbe = r
      st.lastCheckedAt = new Date().toISOString()
      if (r === "open") {
        st.ok = true
        failCounts.set(port, 0)
      } else if (r === "refused") {
        st.ok = false
        const fails = (failCounts.get(port) || 0) + 1
        failCounts.set(port, fails)
        st.consecutiveRefused = fails
        const lastTry = lastAttempt.get(port) || 0
        if (fails >= cfg.graceFails && Date.now() - lastTry >= cfg.cooldownMs) {
          await healPort(port, cfg)
        }
      } else {
        st.ok = null
      }
    }
    saveStatus(cfg)
  }

  const cfg0 = loadConfig()
  const timer = setInterval(() => { void tick() }, cfg0.intervalMs)
  timer.unref?.()
  const first = setTimeout(() => { void tick() }, 1500)
  first.unref?.()
  globalThis[GUARD_KEY] = { timer, tick }
}

export const BiliGuard = async (_input = {}, options = {}) => {
  try {
    startWatchdog(options)
  } catch {}
  // No provider, no auth, no body rewrite: background watchdog only.
  return {}
}

export default BiliGuard
