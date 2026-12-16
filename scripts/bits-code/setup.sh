#!/usr/bin/env bash
set -eo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$script_dir/../.."

source "$NVM_DIR/nvm.sh"
source "$script_dir/toolkit.sh"

nvm install
bun_version="$(node -p "require('./package.json').devDependencies.bun")"
npm exec --yes --package="bun@$bun_version" -- bun install --frozen-lockfile

unset DD_TRACE_AGENT_URL \
    DD_TRACE_URL \
    DD_TRACE_AGENT_HOSTNAME \
    OTEL_TRACES_EXPORTER \
    OTEL_LOGS_EXPORTER \
    OTEL_METRICS_EXPORTER

docker compose pull localstack
