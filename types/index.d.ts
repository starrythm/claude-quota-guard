export type Band = { level: 'warn' | 'paused'; text: string; canForce: boolean }

declare module 'claude-code' {
  interface PluginState {
    'quota-guard': { band: Band | null }
  }
}
