#!/usr/bin/env bash
# Build the self-hosted images and optionally push them to ECR.
#
#   aws/build.sh                 # all three images, local
#   aws/build.sh sync            # one image: sync | ai-editing | gateway
#   PUSH=1 ECR_REGISTRY=123456789012.dkr.ecr.us-east-1.amazonaws.com aws/build.sh
#
# Images (repository names in ECR):
#   macro-sync           upstream sync image, unchanged, plus the runner
#   macro-ai-editing     upstream AI editing worker bundle plus the runner
#   macro-bedrock-gateway  Anthropic API to Bedrock gateway
#
# Env:
#   TAG           image tag (default: git describe of HEAD)
#   PLATFORM      target platform (default linux/arm64, for Graviton)
#   ECR_REGISTRY  registry to tag and push to (with PUSH=1)
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

TAG="${TAG:-$(git describe --tags --always --dirty)}"
PLATFORM="${PLATFORM:-linux/arm64}"
targets=("${@:-sync ai-editing gateway}")
read -r -a targets <<<"${targets[*]}"

build() { # build <image> <dockerfile> <context> [extra docker args...]
  local image="$1" file="$2" context="$3"
  shift 3
  echo "==> ${image}:${TAG} (${PLATFORM})"
  docker build --platform "$PLATFORM" -f "$file" -t "${image}:${TAG}" "$@" "$context"
}

for target in "${targets[@]}"; do
  case "$target" in
    sync)
      upstream="macro-sync-service:upstream-${TAG}"
      build macro-sync-service docker/sync-service.Dockerfile . -t "$upstream"
      build macro-sync aws/sync-service/Dockerfile . --build-arg "UPSTREAM_IMAGE=${upstream}"
      ;;
    ai-editing) build macro-ai-editing aws/ai-editing/Dockerfile . ;;
    gateway) build macro-bedrock-gateway aws/bedrock-gateway/Dockerfile aws/bedrock-gateway ;;
    *) echo "unknown target: $target (sync | ai-editing | gateway)" >&2; exit 2 ;;
  esac
done

if [[ "${PUSH:-0}" == "1" ]]; then
  : "${ECR_REGISTRY:?set ECR_REGISTRY to push}"
  region="$(cut -d. -f4 <<<"$ECR_REGISTRY")"
  aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$ECR_REGISTRY"
  for target in "${targets[@]}"; do
    case "$target" in
      sync) image=macro-sync ;;
      ai-editing) image=macro-ai-editing ;;
      gateway) image=macro-bedrock-gateway ;;
    esac
    docker tag "${image}:${TAG}" "${ECR_REGISTRY}/${image}:${TAG}"
    docker push "${ECR_REGISTRY}/${image}:${TAG}"
    echo "pushed ${ECR_REGISTRY}/${image}:${TAG}"
  done
fi
