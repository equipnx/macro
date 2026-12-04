#!/usr/bin/env bash
# Build the self-hosted sync image: the upstream image first, unchanged, then
# the runner layer on top of it. Optionally push to ECR.
#
#   aws/sync-service/build.sh                      # local build
#   PUSH=1 ECR_REPO=123456789012.dkr.ecr.us-east-1.amazonaws.com/macro-sync aws/sync-service/build.sh
#
# Env:
#   TAG       image tag (default: git describe of HEAD)
#   PLATFORM  target platform (default linux/arm64, for Graviton hosts)
#   IMAGE     local image name (default macro-sync-aws)
#   ECR_REPO  ECR repository URI to tag and push to (with PUSH=1)
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

TAG="${TAG:-$(git describe --tags --always --dirty)}"
PLATFORM="${PLATFORM:-linux/arm64}"
IMAGE="${IMAGE:-macro-sync-aws}"
UPSTREAM="macro-sync-service:upstream-${TAG}"

echo "==> building upstream sync image (${UPSTREAM}, ${PLATFORM})"
docker build --platform "$PLATFORM" \
  -f docker/sync-service.Dockerfile -t "$UPSTREAM" .

echo "==> building runner image (${IMAGE}:${TAG})"
docker build --platform "$PLATFORM" \
  --build-arg "UPSTREAM_IMAGE=${UPSTREAM}" \
  -f aws/sync-service/Dockerfile -t "${IMAGE}:${TAG}" .

if [[ "${PUSH:-0}" == "1" ]]; then
  : "${ECR_REPO:?set ECR_REPO to push}"
  registry="${ECR_REPO%%/*}"
  region="$(cut -d. -f4 <<<"$registry")"
  aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry"
  docker tag "${IMAGE}:${TAG}" "${ECR_REPO}:${TAG}"
  docker push "${ECR_REPO}:${TAG}"
  echo "pushed ${ECR_REPO}:${TAG}"
fi
