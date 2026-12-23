import { test } from 'node:test'

await import(new URL('../../imports-same-name.mjs', import.meta.url))

test('imports a file with the same name', () => {})
