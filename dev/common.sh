#!/usr/bin/env bash
# Steps shared by dev/run-local.sh and dev/run-native.sh. Sourced, not run.
# Expects the caller to have `cd`ed to the repository root and to have set
# ARMADACTL, QUEUE, AGENT_IMAGE and NODE.

# The kernel image the dev scripts start sessions with, unless
# MARIMOHUB_COMPUTE_IMAGE says otherwise. marimohub publishes this image from its
# main branch with no per-release tag (`latest` and the marimo-version tag are
# overwritten), so it is pinned by digest to the build that matches the
# marimohub release in the Dockerfile. 0.7.3: marimo 0.26.0, the 0.7.3 notebook
# bridge and marimo-pair, built 2026-12-03 from marimohub main at 13b2ad89e, the
# last image build before the v0.7.3 tag (nothing the image is built from
# changes between the two).
# Bump it together with the Dockerfile.
SANDBOX_IMAGE=ghcr.io/marimo-team/marimo-sandbox:py3.13-marimo0.26.0@sha256:f52529ebdce76fce289666680ca1bb394e3d8aa9bae37db8988f8cb15e9985aa

# Build the kernel agent image for the worker node's architecture and import it
# into the node's containerd. The agent runs on the node, so it is built for the
# node and not for marimohub, which is amd64 under emulation on Apple Silicon.
build_agent_image() {
	echo "==> building the kernel agent image"
	case "$(docker exec "$NODE" uname -m)" in
	aarch64) PLATFORM=linux/arm64 ;;
	x86_64) PLATFORM=linux/amd64 ;;
	*) echo "unknown node architecture"; exit 1 ;;
	esac
	docker build --platform "$PLATFORM" -t "$AGENT_IMAGE" agent

	# `kind load docker-image` fails on multi-platform manifests from Docker
	# Desktop's containerd image store ("content digest ... not found"), so the
	# archive goes straight into the node's containerd, for the one platform.
	echo "==> loading it into the kind node"
	docker save "$AGENT_IMAGE" | docker exec -i "$NODE" ctr -n k8s.io images import --platform "$PLATFORM" - >/dev/null
}

ensure_queue() {
	echo "==> ensuring Armada queue '$QUEUE' exists"
	local queue_out
	if ! queue_out=$("$ARMADACTL" create queue "$QUEUE" 2>&1); then
		# Only an existing queue is benign; anything else (missing binary, auth) is fatal.
		case "$queue_out" in
		*"already exists"*) ;;
		*)
			echo "$queue_out"
			exit 1
			;;
		esac
	fi
}
