#!/usr/bin/env node
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configFromArgs, loadConfig, SERVICE_NAME } from "./lib/config.mjs";
import { createRuntime, probeGuardHealth } from "./lib/runtime.mjs";
import { HOME, parseArgs, probeTcp, readJsonSafe, requestJson, sleep } from "./lib/util.mjs";

const CLI_PATH = fileURLToPath(import.meta.url);

function startArgs(config) {
  return [
    CLI_PATH,
    "start",
    "--host", config.host,
    "--port", String(config.port),
    "--target-host", config.targetHost,
    "--target-port", String(config.targetPort),
    "--state-dir", config.stateDir,
  ];
}

async function ensureRuntime(config) {
  const existing = await probeGuardHealth(config);
  if (existing) {
    process.stdout.write(JSON.stringify({ ok: true, alreadyRunning: true, runtime: existing }) + "\n");
    return 0;
  }
  if (await probeTcp(config.port, config.host, 800) === "open") {
    process.stderr.write(`magpie-bili-guard: ${config.host}:${config.port} is occupied by a foreign service; refusing to replace it\n`);
    return 1;
  }

  const child = spawn(process.execPath, startArgs(config), {
    cwd: HOME,
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  child.unref();
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    await sleep(200);
    const runtime = await probeGuardHealth(config);
    if (runtime) {
      process.stdout.write(JSON.stringify({ ok: true, started: true, runtime }) + "\n");
      return 0;
    }
  }
  process.stderr.write(`magpie-bili-guard: runtime did not become healthy within 12s (spawned pid ${child.pid})\n`);
  return 1;
}

async function startRuntime(config) {
  const existing = await probeGuardHealth(config);
  if (existing) {
    process.stdout.write(`magpie-bili-guard already running (pid ${existing.pid}, runtime ${existing.runtimeId})\n`);
    return null;
  }
  try {
    const runtime = await createRuntime(config, { mode: "standalone" });
    process.stdout.write(`[magpie-bili-guard] listening on http://${config.host}:${config.port} -> http://${config.targetHost}:${config.targetPort} (pid ${process.pid}, runtime ${runtime.runtimeId})\n`);
    let closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      await runtime.close();
      process.exit(0);
    };
    process.on("SIGINT", close);
    process.on("SIGTERM", close);
    return runtime;
  } catch (error) {
    process.stderr.write(`magpie-bili-guard start failed: ${error?.message || error}\n`);
    process.exitCode = 1;
    return null;
  }
}

async function status(config) {
  try {
    const result = await requestJson(`http://${config.host}:${config.port}/__bili-guard/status`, 3000);
    if (!result.ok || result.json?.service !== SERVICE_NAME) throw new Error(`unexpected status response (${result.status})`);
    process.stdout.write(JSON.stringify(result.json, null, 2) + "\n");
    return 0;
  } catch (error) {
    process.stderr.write(`magpie-bili-guard status unavailable: ${error?.message || error}\n`);
    return 1;
  }
}

async function doctor(config) {
  const report = {
    service: SERVICE_NAME,
    listen: `http://${config.host}:${config.port}`,
    target: `http://${config.targetHost}:${config.targetPort}`,
    runtime: null,
    upstream: null,
    claude: {},
    ok: false,
  };
  report.runtime = (await probeGuardHealth(config)) || null;
  try {
    const upstream = await requestJson(`http://${config.targetHost}:${config.targetPort}/__bili/health`, 3000);
    report.upstream = { reachable: upstream.ok, status: upstream.status, body: upstream.json || upstream.text.slice(0, 300) };
  } catch (error) {
    report.upstream = { reachable: false, error: error?.message || String(error) };
  }
  const settingsPath = path.join(HOME, ".claude", "settings.json");
  const claudeJsonPath = path.join(HOME, ".claude.json");
  const settings = readJsonSafe(settingsPath);
  const claudeJson = readJsonSafe(claudeJsonPath);
  const expectedOrigin = `http://${config.host}:${config.port}`;
  report.claude = {
    settingsPath,
    baseUrl: settings?.env?.ANTHROPIC_BASE_URL || null,
    baseUrlPinned: typeof settings?.env?.ANTHROPIC_BASE_URL === "string"
      && settings.env.ANTHROPIC_BASE_URL.startsWith(expectedOrigin + "/"),
    mcpProxy: claudeJson?.mcpServers?.bili?.env?.BILI_MCP_PROXY || null,
    mcpProxyPinned: claudeJson?.mcpServers?.bili?.env?.BILI_MCP_PROXY === expectedOrigin,
    sessionStartHookPinned: JSON.stringify(settings?.hooks?.SessionStart || []).includes("session-start-hook.mjs")
      && (JSON.stringify(settings?.hooks?.SessionStart || []).includes("--magpie-bili-guard")
        || JSON.stringify(settings?.hooks?.SessionStart || []).includes("magpie-bili-guard")),
  };
  report.ok = Boolean(
    report.runtime?.ok
      && report.upstream?.reachable
      && report.claude.baseUrlPinned
      && report.claude.mcpProxyPinned
      && report.claude.sessionStartHookPinned,
  );
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return report.ok ? 0 : 1;
}

async function stopRuntime(config) {
  const health = await probeGuardHealth(config);
  if (!health?.pid) {
    process.stdout.write("magpie-bili-guard runtime is not running\n");
    return 0;
  }
  if (health.pid === process.pid || health.service !== SERVICE_NAME) {
    process.stderr.write("refusing to stop an unidentified process\n");
    return 1;
  }
  process.kill(health.pid, "SIGTERM");
  process.stdout.write(`stopped magpie-bili-guard pid ${health.pid}\n`);
  return 0;
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || (args.ensure ? "ensure" : "start");
const config = loadConfig(configFromArgs(args));

if (command === "ensure" || args.ensure) {
  process.exitCode = await ensureRuntime(config);
} else if (command === "start") {
  await startRuntime(config);
} else if (command === "status") {
  process.exitCode = await status(config);
} else if (command === "doctor") {
  process.exitCode = await doctor(config);
} else if (command === "stop") {
  process.exitCode = await stopRuntime(config);
} else if (command === "version" || args.version) {
  const pkg = readJsonSafe(path.join(path.dirname(CLI_PATH), "package.json"));
  process.stdout.write(`${pkg?.version || "unknown"}\n`);
} else {
  process.stderr.write("usage: node cli.mjs [start|ensure|status|doctor|stop|version] [--port 18790] [--target-port 18789] [--state-dir <dir>]\n");
  process.exitCode = 1;
}
