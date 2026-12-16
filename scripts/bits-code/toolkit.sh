#!/usr/bin/env bash

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# Install dogbrew so we can install APM AI Integration Toolkit. Used by IDM for integration work.
curl -fsS --retry 5 --retry-delay 2 https://cli-mgmt-api.us1.ddbuild.io/internal/api/v1/bootstrap | bash
export PATH="/opt/dogbrew/bin:$PATH"
dogbrew install dd-apm
dd-apm version
dd-apm config add-repo dd_trace_js "$repo_root" --default

# Toolkit creates a context bundle, ignore that location so it doesn't get included in the PR
exclude_file="$(git -C "$repo_root" rev-parse --git-path info/exclude)"
if ! grep -Fqx '.dd-apm-byo-agent/' "$exclude_file" 2>/dev/null; then
  printf '\n.dd-apm-byo-agent/\n' >> "$exclude_file"
fi
