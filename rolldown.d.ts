import type { Plugin } from 'rolldown'

/**
 * Instruments the dependencies bundled by a Rolldown build producing Node.js code. The build targets Node.js unless
 * `platform` is set to another value, which is refused.
 */
export function datadogRolldown (): Plugin
