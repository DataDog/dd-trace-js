#!/usr/bin/env sh

set -e

# Keep downlevel output to exercise source maps across transformed line numbers.
./node_modules/.bin/tsc --sourceMap --target ES5 --module commonjs --moduleResolution node \
  --types node --strict false --esModuleInterop false --newLine lf --ignoreDeprecations 6.0 --noEmitOnError \
  integration-tests/code-origin/typescript.ts

# TypeScript omits the final newline after its sourceMappingURL comment.
printf '\n' >> integration-tests/code-origin/typescript.js
