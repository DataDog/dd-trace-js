const text = (name: string) => ({ type: 'text', value: process.env[name] ?? '' })

const compatibilityDate = process.env.COMPATIBILITY_DATE ?? '2026-12-01'

export default {
  worker: {
    compatibilityDate,
    // On by default since then.
    compatibilityFlags: compatibilityDate < '2026-08-04' ? ['nodejs_compat'] : [],
    entrypoint: './hono.mjs',
    // Only for the development server. The tests run builds with an environment of their own.
    env: {
      DD_SERVICE: text('DD_SERVICE'),
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: text('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'),
      UPSTREAM_URL: text('UPSTREAM_URL'),
    },
    name: 'hono',
  },
}
