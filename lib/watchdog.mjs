import fs from "node:fs";
import { spawn } from "node:child_process";
import { HOME, probeTcp, writeJsonAtomic } from "./util.mjs";

/**
 * Out-of-band bili process watchdog. It only heals a port after repeated,
 * explicit ECONNREFUSED results; timeouts never cause a duplicate spawn.
 */
export class BiliWatchdog {
  constructor({ getConfig, log, getRuntimeStatus }) {
    this.getConfig = getConfig;
    this.log = log;
    this.getRuntimeStatus = getRuntimeStatus;
    this.startedAt = new Date().toISOString();
    this.lastTickAt = "";
    this.ports = {};
    this.failCounts = new Map();
    this.lastAttempt = new Map();
    this.healing = new Set();
    this.timer = null;
    this.firstTimer = null;
    this.ticking = false;
    this.closed = false;
  }

  start() {
    if (this.timer || this.closed) return;
    const config = this.getConfig();
    if (!config.watchdogEnabled) return;
    this.timer = setInterval(() => { void this.tick(); }, config.intervalMs);
    this.timer.unref?.();
    this.firstTimer = setTimeout(() => { void this.tick(); }, 1500);
    this.firstTimer.unref?.();
  }

  async tick() {
    if (this.ticking || this.closed) return;
    this.ticking = true;
    const config = this.getConfig();
    this.lastTickAt = new Date().toISOString();
    try {
      for (const port of config.ports) {
        const key = String(port);
        const state = (this.ports[key] ||= { port });
        if (this.healing.has(port)) {
          state.healing = true;
          continue;
        }
        state.healing = false;
        const result = await probeTcp(port);
        state.lastProbe = result;
        state.lastCheckedAt = new Date().toISOString();
        if (result === "open") {
          state.ok = true;
          state.consecutiveRefused = 0;
          this.failCounts.set(port, 0);
        } else if (result === "refused") {
          state.ok = false;
          const fails = (this.failCounts.get(port) || 0) + 1;
          this.failCounts.set(port, fails);
          state.consecutiveRefused = fails;
          const lastTry = this.lastAttempt.get(port) || 0;
          if (fails >= config.graceFails && Date.now() - lastTry >= config.cooldownMs) {
            await this.healPort(port, config);
          }
        } else {
          state.ok = null;
        }
      }
      this.saveStatus(config);
    } catch (error) {
      this.log("warn", `watchdog tick error: ${error?.message || error}`);
    } finally {
      this.ticking = false;
    }
  }

  async healPort(port, config) {
    this.healing.add(port);
    this.lastAttempt.set(port, Date.now());
    const state = (this.ports[String(port)] ||= { port });
    state.healAttempts = (state.healAttempts || 0) + 1;
    state.lastHealAt = new Date().toISOString();
    state.lastHealOk = null;
    try {
      if (!config.biliScript || !fs.existsSync(config.biliScript)) {
        state.lastHealOk = false;
        state.lastHealNote = `bili script not found: ${config.biliScript || "(empty)"}`;
        return;
      }
      const args = [config.biliScript, "start", "--port", String(port)];
      if (globalThis.Bun?.spawn) {
        const child = globalThis.Bun.spawn([config.nodeExe, ...args], {
          cwd: HOME,
          stdio: ["ignore", "ignore", "ignore"],
          detached: true,
          windowsHide: true,
        });
        child.unref?.();
        state.lastSpawnPid = child.pid;
      } else {
        const child = spawn(config.nodeExe, args, {
          cwd: HOME,
          stdio: "ignore",
          detached: true,
          windowsHide: true,
        });
        child.unref();
        state.lastSpawnPid = child.pid;
      }
      this.log("info", `bili heal spawned port=${port} pid=${state.lastSpawnPid}`);

      const deadline = Date.now() + config.healTimeoutMs;
      while (Date.now() < deadline && !this.closed) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (await probeTcp(port) === "open") {
          state.lastHealOk = true;
          state.healCount = (state.healCount || 0) + 1;
          state.lastHealNote = "port listening again";
          this.failCounts.set(port, 0);
          return;
        }
      }
      state.lastHealOk = false;
      state.lastHealNote = "spawned but port not listening within timeout";
    } catch (error) {
      state.lastHealOk = false;
      state.lastHealNote = `heal error: ${String(error?.message || error).slice(0, 200)}`;
    } finally {
      this.healing.delete(port);
    }
  }

  saveStatus(config) {
    try {
      writeJsonAtomic(config.statusFile, {
        service: "magpie-bili-guard",
        startedAt: this.startedAt,
        lastTickAt: this.lastTickAt,
        config: {
          ports: config.ports,
          intervalMs: config.intervalMs,
          graceFails: config.graceFails,
        },
        ports: this.ports,
        runtime: this.getRuntimeStatus?.(),
      });
    } catch (error) {
      this.log("warn", `status write error: ${error?.message || error}`);
    }
  }

  getStatus() {
    return {
      startedAt: this.startedAt,
      lastTickAt: this.lastTickAt,
      ports: this.ports,
      healing: [...this.healing],
    };
  }

  close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.timer = null;
    this.firstTimer = null;
  }
}
