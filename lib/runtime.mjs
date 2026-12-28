import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_VERSION, SERVICE_NAME, loadConfig, setLatestPluginOptions } from "./config.mjs";
import { createLogger, readJsonSafe, requestJson } from "./util.mjs";
import { createGuardProxy } from "./proxy.mjs";
import { BiliWatchdog } from "./watchdog.mjs";
import { createTrafficPatches } from "../patches/index.mjs";

const RUNTIME_KEY = Symbol.for("magpie-bili-guard.runtime.v1");
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = readJsonSafe(path.join(PACKAGE_ROOT, "package.json"))?.version || "0.0.0";

export async function probeGuardHealth(config) {
  try {
    const result = await requestJson(`http://${config.host}:${config.port}/__bili-guard/health`, 3000);
    if (result.ok && result.json?.ok && result.json?.service === SERVICE_NAME) return result.json;
    if (process.env.BILI_GUARD_DEBUG) {
      console.error(`guard health probe rejected: status=${result.status} service=${result.json?.service}`);
    }
  } catch (error) {
    if (process.env.BILI_GUARD_DEBUG) {
      console.error(`guard health probe error: ${error?.message || error}`);
    }
  }
  return undefined;
}

export async function createRuntime(overrides = {}, { mode = "standalone" } = {}) {
  const config = loadConfig(overrides);
  const runtimeId = crypto.randomUUID();
  const log = createLogger(config.logFile);
  const patches = createTrafficPatches({ config, log });
  let runtime;
  const proxy = createGuardProxy({
    getConfig: () => config,
    patches,
    log,
    getStatus: () => runtime.getStatus(),
  });
  const watchdog = new BiliWatchdog({
    getConfig: () => config,
    log,
    getRuntimeStatus: () => ({
      service: SERVICE_NAME,
      version: VERSION,
      runtimeId,
      mode,
      pid: process.pid,
      listen: { host: config.host, port: config.port },
      target: { host: config.targetHost, port: config.targetPort },
    }),
  });

  runtime = {
    service: SERVICE_NAME,
    apiVersion: API_VERSION,
    version: VERSION,
    runtimeId,
    mode,
    pid: process.pid,
    config,
    async configure(options = {}) {
      setLatestPluginOptions(options);
      const next = loadConfig();
      if (next.port !== config.port || next.host !== config.host) {
        log("warn", `listen change requires runtime restart; keeping ${config.host}:${config.port}`);
        next.port = config.port;
        next.host = config.host;
      }
      if (next.stateDir !== config.stateDir) {
        log("warn", `stateDir change requires runtime restart; keeping ${config.stateDir}`);
        next.stateDir = config.stateDir;
        next.logFile = config.logFile;
      }
      Object.assign(config, next);
      return runtime;
    },
    getStatus() {
      const patchStatus = {};
      for (const patch of patches) patchStatus[patch.id] = patch.getStatus?.() || {};
      // Compatibility with the previous shim's status fields.
      const isolation = patchStatus["claude-subagent-isolation"];
      return {
        ok: true,
        service: SERVICE_NAME,
        apiVersion: API_VERSION,
        version: VERSION,
        runtimeId,
        mode,
        pid: process.pid,
        startedAt: proxy.getStats().startedAt,
        listen: { host: config.host, port: config.port },
        listenPort: config.port,
        target: `${config.targetHost}:${config.targetPort}`,
        requestTimeoutDisabled: proxy.server.requestTimeout === 0,
        proxy: proxy.getStats(),
        stats: isolation?.stats || {},
        toolUseMapSize: isolation?.toolUseMapSize || 0,
        witnessMapSize: isolation?.witnessMapSize || 0,
        patches: patchStatus,
        watchdog: watchdog.getStatus(),
      };
    },
    async close() {
      watchdog.close();
      for (const patch of patches) {
        try { patch.close?.(); } catch {}
      }
      await proxy.close();
      if (globalThis[RUNTIME_KEY]) {
        try {
          const current = await globalThis[RUNTIME_KEY];
          if (current?.runtimeId === runtimeId) delete globalThis[RUNTIME_KEY];
        } catch {}
      }
    },
  };

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      proxy.server.once("error", onError);
      proxy.server.listen(config.port, config.host, () => {
        proxy.server.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    watchdog.close();
    for (const patch of patches) {
      try { patch.close?.(); } catch {}
    }
    throw error;
  }
  proxy.server.on("error", (error) => log("error", `proxy server error: ${error?.message || error}`));
  watchdog.start();
  log("info", `runtime started service=${SERVICE_NAME} version=${VERSION} mode=${mode} pid=${process.pid} listen=${config.host}:${config.port} target=${config.targetHost}:${config.targetPort}`);
  return runtime;
}

/**
 * OpenCode/Magpie plugin entry uses a global promise so hot reloads and
 * concurrent factory calls share exactly one listener and watchdog.
 */
export async function startPluginRuntime(options = {}) {
  if (globalThis[RUNTIME_KEY]) {
    const existing = await globalThis[RUNTIME_KEY];
    if (existing?.external) return existing;
    return existing.configure(options);
  }

  const pending = (async () => {
    setLatestPluginOptions(options);
    const config = loadConfig();
    const external = await probeGuardHealth(config);
    if (external) {
      return {
        external: true,
        service: SERVICE_NAME,
        runtimeId: external.runtimeId,
        mode: "external",
        pid: external.pid,
        configure: async () => globalThis[RUNTIME_KEY] && await globalThis[RUNTIME_KEY],
        getStatus: async () => (await requestJson(`http://${config.host}:${config.port}/__bili-guard/status`)).json,
        close: async () => {},
      };
    }
    return createRuntime({}, { mode: "plugin" });
  })();
  globalThis[RUNTIME_KEY] = pending;
  try {
    const runtime = await pending;
    // Do not permanently cache an external process in this plugin host. If it
    // exits, a later plugin reload can create the in-process runtime instead.
    if (runtime.external && globalThis[RUNTIME_KEY] === pending) delete globalThis[RUNTIME_KEY];
    return runtime;
  } catch (error) {
    if (globalThis[RUNTIME_KEY] === pending) delete globalThis[RUNTIME_KEY];
    throw error;
  }
}
