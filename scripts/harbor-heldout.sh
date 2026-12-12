#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

HARBOR_BIN="${HARBOR_BIN:-$(command -v harbor || echo "$HOME/.local/bin/harbor")}"
DATASET="swe-rebench/swe-rebench-leaderboard"
JOBS_DIR="runs/harbor-heldout"
PI_VERSION="1.9.1"

usage() {
  cat <<'EOF'
Usage:
  ./scripts/harbor-heldout.sh A | B | Best
  ./scripts/harbor-heldout.sh -Config A | B | Best
  ./scripts/harbor-heldout.sh resume <A|B|Best>

Configurations:
  A     Pi pinned to google/gemini-4-hydrogen
  B     Pi pinned to openrouter/nvidia/nemotron-3-ultra-550b-a55b:free
  Best  CopperlinePi router (extensions/router.ts + heuristic engine)
EOF
}

if [[ ! -x "$HARBOR_BIN" ]]; then
  echo "Harbor CLI not found at '$HARBOR_BIN'." >&2
  exit 1
fi

if [[ ! -f "$ROOT_DIR/.env" ]]; then
  echo "Missing .env file in $ROOT_DIR." >&2
  exit 1
fi

if [[ ! -f "$ROOT_DIR/HELDOUT.md" ]]; then
  echo "Missing HELDOUT.md in $ROOT_DIR." >&2
  exit 1
fi

ACTION="run"
CONFIG=""

case "${1:-}" in
  ""|-h|--help|help)
    usage
    exit 0
    ;;
  -Config|--config|-c)
    CONFIG="${2:-}"
    ;;
  resume)
    ACTION="resume"
    CONFIG="${2:-}"
    ;;
  *)
    CONFIG="${1:-}"
    ;;
esac

CONFIG_LOWER="$(echo "$CONFIG" | tr '[:upper:]' '[:lower:]')"
case "$CONFIG_LOWER" in
  a)    JOB_NAME="config-a" ;;
  b)    JOB_NAME="config-b" ;;
  best) JOB_NAME="config-best" ;;
  *)
    echo "Unknown config: '$CONFIG'" >&2
    usage >&2
    exit 1
    ;;
esac

if [[ "$ACTION" == "resume" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env"
  set +a
  exec env PYTHONPATH="$ROOT_DIR" "$HARBOR_BIN" jobs resume -p "$JOBS_DIR/$JOB_NAME"
fi

TASK_FLAGS=()
while IFS=: read -r task_id _; do
  task_id="$(echo "$task_id" | xargs)"
  [[ -z "$task_id" ]] && continue
  TASK_FLAGS+=("-i" "swe-rebench/$task_id")
done < "$ROOT_DIR/HELDOUT.md"

if [[ ${#TASK_FLAGS[@]} -eq 0 ]]; then
  echo "No held-out tasks found in HELDOUT.md." >&2
  exit 1
fi

COMMON_ARGS=(
  run
  -d "$DATASET"
  -n 1
  --env docker
  --environment-build-timeout-multiplier 3.0
  --ak "version=$PI_VERSION"
  --env-file "$ROOT_DIR/.env"
  --jobs-dir "$JOBS_DIR"
  --job-name "$JOB_NAME"
  --yes
  "${TASK_FLAGS[@]}"
)

case "$CONFIG_LOWER" in
  a)
    exec "$HARBOR_BIN" "${COMMON_ARGS[@]}" \
      --agent pi \
      --model google/gemini-4-hydrogen \
      --api-key-name GEMINI_API_KEY
    ;;
  b)
    exec "$HARBOR_BIN" "${COMMON_ARGS[@]}" \
      --agent pi \
      --model openrouter/nvidia/nemotron-3-ultra-550b-a55b:free
    ;;
  best)
    exec env PYTHONPATH="$ROOT_DIR" "$HARBOR_BIN" "${COMMON_ARGS[@]}" \
      --agent harbor_adapter.copperline_pi:CopperlinePi \
      --model openrouter/nvidia/nemotron-3-ultra-550b-a55b:free \
      --ak engine=heuristic
    ;;
esac

