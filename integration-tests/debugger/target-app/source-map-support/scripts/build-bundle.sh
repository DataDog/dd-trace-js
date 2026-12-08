#!/usr/bin/env sh

set -e

sh "$(dirname "$0")/build-typescript.sh"

ESBUILD=$(node -p "require('./versions/esbuild').getPath('esbuild/bin/esbuild')")
"$ESBUILD" integration-tests/debugger/target-app/source-map-support/typescript.ts \
  --bundle \
  --platform=node \
  --target=node22 \
  --packages=external \
  --resolve-extensions=.js,.ts \
  --sourcemap \
  --sources-content=false \
  --outfile=integration-tests/debugger/target-app/source-map-support/bundle.js

# For testing that relative paths in the sources array also work
SOURCE_MAP=integration-tests/debugger/target-app/source-map-support/bundle.js.map
sed 's/hello\/world.ts/hello\/.\/world.ts/g' "$SOURCE_MAP" > "$SOURCE_MAP.tmp"
mv "$SOURCE_MAP.tmp" "$SOURCE_MAP"
