// magpie-bili-guard
// OpenCode-style plugin for Magpie's persistent Bun plugin host.
// The entry is intentionally thin: lifecycle, watchdog, HTTP transport and
// traffic patches live in lib/ and patches/ so future bili fixes share one
// runtime, one port and one set of operational tools.

import { startPluginRuntime } from "./lib/runtime.mjs";

export const BiliGuard = async (_input = {}, options = {}) => {
  try {
    await startPluginRuntime(options);
  } catch (error) {
    // A plugin load failure must not crash Magpie's shared plugin host.
    console.error(`[magpie-bili-guard] runtime start failed: ${error?.message || error}`);
  }
  // No provider/auth registration; all capabilities are local background services.
  return {};
};

export default BiliGuard;
