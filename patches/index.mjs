import { createClaudeSubagentIsolation } from "./claude-subagent-isolation.mjs";

/**
 * Ordered traffic-patch registry. Add future bili fixes here rather than adding
 * another proxy process or embedding conditionals in the HTTP transport.
 */
export const PATCH_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: "claude-subagent-isolation",
    enabled: (config) => config.patches.claudeSubagentIsolation,
    create: createClaudeSubagentIsolation,
  }),
]);

export function createTrafficPatches(context) {
  const patches = [];
  for (const definition of PATCH_DEFINITIONS) {
    if (!definition.enabled(context.config)) continue;
    const patch = definition.create(context);
    if (patch.id !== definition.id) throw new Error(`patch id mismatch: ${definition.id}`);
    patches.push(patch);
  }
  return patches;
}
