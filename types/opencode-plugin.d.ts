/**
 * Ambient types for the OpenCode plugin API.
 *
 * bin/runbook/opencode/subconscious-compaction.ts imports `Plugin` from
 * "@opencode-ai/plugin". The extension is loaded and compiled by OpenCode
 * itself; this repository only typechecks the source with `npm run
 * typecheck`, so the minimal surface the extension uses is declared here
 * instead of adding the SDK as a dependency.
 */
declare module '@opencode-ai/plugin' {
  export type Hooks = Record<string, (...args: any[]) => unknown>;
  export type Plugin = (input?: unknown, options?: Record<string, unknown>) => Promise<Hooks>;
}
