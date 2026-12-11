#!/usr/bin/env bash
set -euo pipefail

IMAGE_TAG="${IMAGE_TAG:-copperline-pi-router:local}"
ENV_FILE="${ENV_FILE:-.env}"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "ERROR: ${ENV_FILE} not found. Copy .env.example to .env and set GEMINI_API_KEY + OPENROUTER_API_KEY." >&2
  exit 1
fi

echo "==> [1/3] Building isolated Pi Docker container (${IMAGE_TAG}) from Dockerfile.pi..."
docker build -f Dockerfile.pi -t "${IMAGE_TAG}" .

echo "==> [2/3] Verifying pinned Pi CLI version inside container..."
docker run --rm --entrypoint pi "${IMAGE_TAG}" --version

mkdir -p traces runs

echo "==> [3/3] Running live \$0 free-tier verification inside Docker:"
echo "    Starts Pi on Tier 1 (openrouter/nvidia/nemotron-3-ultra-550b-a55b:free),"
echo "    triggers sensitive_path_floor on payments/ledger.ts via router.ts -> pi.setModel(gemini-4-hydrogen),"
echo "    and verifies whether pi.setModel() takes effect on the VERY NEXT LLM call..."

docker run --rm \
  --env-file "${ENV_FILE}" \
  -v "$(pwd)/traces:/workspace/traces" \
  -v "$(pwd)/runs:/workspace/runs" \
  --entrypoint pi \
  "${IMAGE_TAG}" \
  --model "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" \
  -e ./extensions/setmodel-probe.ts \
  -e ./extensions/router.ts \
  --print "Without running bash or editing files, reply in one short sentence confirming that payments/ledger.ts requires sensitive tier-2 review."

echo ""
echo "==> Verification Report (runs/setmodel-report.json):"
cat runs/setmodel-report.json

echo ""
echo "==> Latest JSONL Trace Record:"
ls -1t traces/*.jsonl | head -n 1 | xargs tail -n 1

