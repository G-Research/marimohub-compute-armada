#!/usr/bin/env bash
# Bring up the local Armada the dev loop runs against: the `armada` kind cluster
# from armada-operator's quickstart. Clones armada-operator first if it is not
# there yet. If the cluster already exists, only checks that Armada in it is
# healthy: containers that are "Up" can still hold a broken Armada (Pulsar's
# bookie in a crash loop after a restart is the usual case), and the fix for
# that is `mise run armada:down` and then `mise run armada:up`.
set -euo pipefail

cd "$(dirname "$0")/.."

# The Makefile sets its own KIND_CLUSTER_NAME, so only a command-line value reaches it.
CLUSTER=${KIND_CLUSTER_NAME:-armada}
OPERATOR=${ARMADA_OPERATOR:-$HOME/Projects/armada-operator}
# armada-operator's Makefile installs kind under its own bin/; fall back to PATH.
KIND=${KIND:-$OPERATOR/bin/tooling/kind}

# kubectl inside the control-plane node, so no host kubeconfig or context is needed.
in_cluster() {
	docker exec "$CLUSTER-control-plane" kubectl --kubeconfig /etc/kubernetes/admin.conf "$@"
}

if [ ! -d "$OPERATOR" ]; then
	echo "==> cloning armada-operator into $OPERATOR"
	git clone https://github.com/armadaproject/armada-operator "$OPERATOR"
fi

command -v "$KIND" >/dev/null 2>&1 || KIND=kind
# Captured first: `grep -q` quitting early could fail a pipe under pipefail.
clusters=$("$KIND" get clusters 2>/dev/null || true)
if grep -qx "$CLUSTER" <<<"$clusters"; then
	echo "==> kind cluster '$CLUSTER' exists; checking Armada in it"
	# A read loop, not mapfile: macOS still ships bash 3.2.
	nodes=()
	while IFS= read -r node; do nodes+=("$node"); done < <("$KIND" get nodes --name "$CLUSTER")
	# Also what keeps "${nodes[@]}" from tripping set -u on bash 3.2.
	if [ "${#nodes[@]}" -eq 0 ]; then
		echo "    no node containers found for '$CLUSTER'; recreate the cluster:"
		echo "    mise run armada:down && mise run armada:up"
		exit 1
	fi
	stopped=false
	for node in "${nodes[@]}"; do
		[ "$(docker inspect -f '{{.State.Running}}' "$node" 2>/dev/null || true)" = true ] || stopped=true
	done
	if [ "$stopped" = true ]; then
		docker start "${nodes[@]}" >/dev/null
		echo "==> waiting for the API server"
		ready=false
		for _ in $(seq 90); do
			in_cluster get --raw /readyz >/dev/null 2>&1 && { ready=true; break; }
			sleep 2
		done
		if [ "$ready" != true ]; then
			echo "    the API server is not up after 3 minutes; recreate the cluster:"
			echo "    mise run armada:down && mise run armada:up"
			exit 1
		fi
		# Deployments still show the state from before the stop until the kubelet
		# reports again and crashing pods crash again, so give that time first.
		echo "==> giving the pods a minute to come back (or fail again)"
		sleep 60
	fi
else
	echo "==> creating kind cluster '$CLUSTER' with Armada (several GB the first time)"
	make -C "$OPERATOR" kind-all KIND_CLUSTER_NAME="$CLUSTER"
fi

if in_cluster -n armada wait --for=condition=Available deployment --all --timeout=180s >/dev/null 2>&1; then
	echo "==> Armada is up: REST API http://localhost:30001, Lookout http://localhost:30000"
else
	echo "==> Armada is not healthy:"
	in_cluster get pods -n armada || true
	in_cluster get pods -n data || true
	echo "    If pulsar-bookie-0 is crash looping, recreate the cluster:"
	echo "    mise run armada:down && mise run armada:up"
	exit 1
fi
