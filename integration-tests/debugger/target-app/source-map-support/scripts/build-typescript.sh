#!/usr/bin/env sh

set -e

# Keep downlevel output to exercise source maps across transformed line numbers.
./node_modules/.bin/tsc --sourceMap --target ES5 --module commonjs --moduleResolution node \
  --types node --strict false --esModuleInterop false --newLine lf --ignoreDeprecations 6.0 --noEmitOnError \
  integration-tests/debugger/target-app/source-map-support/typescript.ts \
  integration-tests/debugger/target-app/source-map-support/hello/world.ts

# TypeScript omits the final newline after its sourceMappingURL comment.
for file in integration-tests/debugger/target-app/source-map-support/typescript.js \
  integration-tests/debugger/target-app/source-map-support/hello/world.js; do
  printf '\n' >> "$file"
done
