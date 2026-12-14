import type { Plugin } from 'rolldown'

/** Instruments bundled dependencies. Defaults to `platform: 'node'` and rejects other platforms. */
export function datadogRolldown (): Plugin
