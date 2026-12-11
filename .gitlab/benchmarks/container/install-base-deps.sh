#!/usr/bin/env bash

set -ex

apt-get update && apt-get install --no-install-recommends -y \
  wget curl ca-certificates valgrind \
  git openssh-client hwinfo jq procps \
  software-properties-common build-essential libnss3-dev

# Prebuilt, relocatable CPython from python-build-standalone (the same builds uv ships).
# Avoids a slow from-source pyenv compile and stays version-pinned + checksum-verified.
# Pinned to 3.9.x: the Benchmarking Platform tooling (bp-runner, benchmark-analyzer,
# github-tools) targets Python 3.9 across the fleet; 3.9.23 is the final 3.9 release
# and the last one python-build-standalone publishes. x86_64 only; this image is
# built for linux/amd64 (sirun ships no arm64 binary).
wget -O /tmp/python.tar.gz https://github.com/astral-sh/python-build-standalone/releases/download/20250902/cpython-3.9.23+20250902-x86_64-unknown-linux-gnu-install_only.tar.gz
echo "9038680028e006d13ea1ff68fdcab0a5494d2026cdd2dbdfb067c5b80b6272f1  /tmp/python.tar.gz" | sha256sum -c -
tar -xzf /tmp/python.tar.gz -C /opt
rm /tmp/python.tar.gz

# bp-install's install.sh runs `pyenv local 3.9` before `python3 -m venv`. CPython
# 3.9 from python-build-standalone is already first on PATH, so selection is a no-op;
# stub pyenv rather than compiling the full pyenv the fleet uses.
cat > /usr/local/bin/pyenv <<'PYENV_STUB'
#!/usr/bin/env bash
exit 0
PYENV_STUB
chmod +x /usr/local/bin/pyenv

# awscli 1.45+ dropped Python 3.9 (requires >=3.10); hold at the last 1.44.x until
# the CPython pin above moves to 3.10+, or pip can't resolve awscli on this image.
pip3 install awscli==1.44.87 virtualenv==21.4.2 setuptools==82.0.1
# Poetry 2.3+ also requires Python >=3.10; 2.2.1 is the last 3.9-compatible release.
curl -sSL https://install.python-poetry.org | POETRY_HOME=/etc/poetry python3 - --version 2.2.1

# Bootstrap bp-install at BP_TOOLS_REF; the Dockerfile passes the same ref to
# bp-install so the packages come from that commit too. The bump campaign rewrites
# this line; keep it a literal 40-hex sha on one line.
BP_TOOLS_REF=c3644f5ef6e622d2778310c05f0bc450a3c8db60
if [ ! -d "/tmp/benchmarking-platform-tools" ]; then
  if [ -n "$CI_JOB_TOKEN" ]; then
    git clone https://gitlab-ci-token:${CI_JOB_TOKEN}@gitlab.ddbuild.io/DataDog/benchmarking-platform-tools /tmp/benchmarking-platform-tools
  else
    mkdir -p ~/.ssh && ssh-keyscan -t rsa github.com >> ~/.ssh/known_hosts
    git clone git@github.com:DataDog/benchmarking-platform-tools /tmp/benchmarking-platform-tools
  fi
fi
git -C /tmp/benchmarking-platform-tools merge-base --is-ancestor "$BP_TOOLS_REF" origin/main || {
  echo "BP_TOOLS_REF $BP_TOOLS_REF is not on benchmarking-platform-tools main" >&2
  exit 1
}
git -C /tmp/benchmarking-platform-tools checkout --detach "$BP_TOOLS_REF"

mkdir -p /app
cp -r /tmp/benchmarking-platform-tools/images/templates/linux/bp-install /app/bp-install
echo "$BP_TOOLS_REF" > /etc/bp-tools-ref
rm -rf /tmp/benchmarking-platform-tools
