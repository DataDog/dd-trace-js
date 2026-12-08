#!/usr/bin/env sh

set -e

UGLIFYJS=$(node -p "require('./versions/uglify-js').getPath('uglify-js/bin/uglifyjs')")
"$UGLIFYJS" integration-tests/debugger/target-app/source-map-support/minify.js \
  -o integration-tests/debugger/target-app/source-map-support/minify.min.js \
  --v8 \
  --source-map url=minify.min.js.map
