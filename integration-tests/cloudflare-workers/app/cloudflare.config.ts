const text = (name: string) => ({ type: 'text', value: process.env[name] ?? '' })

export default {
  worker: {
    compatibilityDate: process.env.COMPATIBILITY_DATE,
    compatibilityFlags: ['nodejs_compat'],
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
