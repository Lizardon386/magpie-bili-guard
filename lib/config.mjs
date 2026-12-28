import path from "node:path";
import {
  HOME,
  defaultBiliScript,
  findNodeExe,
  positiveNumber,
  readJsonSafe,
  validPort,
} from "./util.mjs";

export const SERVICE_NAME = "magpie-bili-guard";
export const API_VERSION = 1;
export const DEFAULT_LISTEN_PORT = 18790;
export const DEFAULT_TARGET_PORT = 18789;

let latestPluginOptions = {};

export function setLatestPluginOptions(options) {
  latestPluginOptions = options && typeof options === "object" && !Array.isArray(options) ? { ...options } : {};
}

export function loadConfig(overrides = {}) {
  const envFile = (process.env.BILI_GUARD_CONFIG && readJsonSafe(process.env.BILI_GUARD_CONFIG)) || {};
  const merged = { ...envFile, ...latestPluginOptions, ...overrides };
  const stateDir = path.resolve(String(
    merged.stateDir
      || process.env.BILI_GUARD_STATE_DIR
      || path.join(HOME, ".cache", "magpie", "bili-guard"),
  ));
  const zone = readJsonSafe(path.join(
    process.env.BILI_STATE_DIR || path.join(HOME, ".local", "state", "billion-context"),
    "port-zone.json",
  ));
  const targetPort = validPort(merged.targetPort)
    || validPort(process.env.BILI_GUARD_TARGET_PORT)
    || validPort(zone?.lanes?.claude)
    || DEFAULT_TARGET_PORT;
  let ports = Array.isArray(merged.ports)
    ? merged.ports.map(validPort).filter(Boolean)
    : [];
  if (ports.length === 0) ports = [targetPort];
  if (!ports.includes(targetPort)) ports.push(targetPort);

  return {
    host: String(merged.host || process.env.BILI_GUARD_HOST || "127.0.0.1"),
    port: validPort(merged.port) || validPort(process.env.BILI_GUARD_PORT) || DEFAULT_LISTEN_PORT,
    targetHost: String(merged.targetHost || process.env.BILI_GUARD_TARGET_HOST || "127.0.0.1"),
    targetPort,
    stateDir,
    statusFile: path.resolve(String(merged.statusFile || process.env.BILI_GUARD_STATUS_FILE || path.join(stateDir, "status.json"))),
    logFile: path.resolve(String(merged.logFile || path.join(stateDir, "guard.log"))),
    ports: [...new Set(ports)],
    intervalMs: positiveNumber(merged.intervalMs, 10_000),
    graceFails: Math.max(1, Math.round(positiveNumber(merged.graceFails, 2))),
    cooldownMs: positiveNumber(merged.cooldownMs, 60_000),
    healTimeoutMs: positiveNumber(merged.healTimeoutMs, 20_000),
    biliScript: merged.biliScript || process.env.BILI_GUARD_BILI_SCRIPT || defaultBiliScript(),
    nodeExe: merged.nodeExe || process.env.BILI_GUARD_NODE || findNodeExe(),
    watchdogEnabled: merged.watchdogEnabled !== false,
    maxBodyBytes: positiveNumber(merged.maxBodyBytes, 96 * 1024 * 1024),
    maxJsonResponseBytes: positiveNumber(merged.maxJsonResponseBytes, 96 * 1024 * 1024),
    maxToolEntries: Math.max(1000, Math.round(positiveNumber(merged.maxToolEntries, 200_000))),
    witnessTtlMs: positiveNumber(merged.witnessTtlMs, 2 * 60 * 60 * 1000),
    patches: {
      claudeSubagentIsolation: merged.patches?.claudeSubagentIsolation !== false
        && merged.claudeSubagentIsolation !== false,
    },
  };
}

export function configFromArgs(args) {
  const overrides = {};
  if (args.host !== undefined) overrides.host = String(args.host);
  if (args.port !== undefined) overrides.port = Number(args.port);
  if (args["target-host"] !== undefined) overrides.targetHost = String(args["target-host"]);
  if (args["target-port"] !== undefined) overrides.targetPort = Number(args["target-port"]);
  if (args["state-dir"] !== undefined) overrides.stateDir = String(args["state-dir"]);
  if (args["status-file"] !== undefined) overrides.statusFile = String(args["status-file"]);
  return overrides;
}
