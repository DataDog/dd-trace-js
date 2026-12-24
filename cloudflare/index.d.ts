import type { TracerOptions } from '..'

/**
 * Traces the requests of a Cloudflare Worker and the supported libraries that handle them. Wrap the default export of
 * the Worker, and import this module before any other, so that the hooks are in place when the other modules load:
 *
 * ```js
 * import { withDatadog } from 'dd-trace/cloudflare'
 * import { Hono } from 'hono'
 *
 * const app = new Hono()
 *
 * export default withDatadog(app)
 * ```
 *
 * The Worker has to be bundled with `dd-trace/esbuild` or `dd-trace/vite`. Before the compatibility date 2026-08-04, it
 * also needs the `nodejs_compat` flag. Traces are sent straight to Datadog, which takes the `DD_API_KEY` secret.
 *
 * @param handler The default export of the Worker. Its `fetch` handler is replaced.
 * @param options The options of `tracer.init()`. The tracer starts with the first request.
 * @returns The same handler.
 */
export function withDatadog<T extends { fetch?: unknown }> (handler: T, options?: TracerOptions): T
