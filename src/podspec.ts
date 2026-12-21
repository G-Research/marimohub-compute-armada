/**
 * The podspec we submit for one kernel session.
 *
 * Armada validates submissions strictly, and the rules that shape this file are
 * documented in docs/DECISIONS.md with citations. The ones that bite:
 *
 * - Resource requests must equal limits, and every container must set both,
 *   init containers included. A server may insist an init container's CPU is
 *   fractional, so the agent's is `100m` and never `1`.
 * - A pod that does not set `activeDeadlineSeconds` inherits the server default,
 *   which ships at 72 hours. A kernel must never inherit that.
 * - The grace period must sit inside the server's bounds, 1s to 5m by default.
 * - A port is only exposable through a service or ingress if the container
 *   declares it as a `containerPort`.
 *
 * The container does not run marimo. marimohub starts the kernel itself through
 * `startProcess` once the sandbox is reachable. What the container runs as
 * PID 1 is the agent (`agent/`): it keeps the container alive, runs the
 * commands marimohub sends on a second port, and reaps what the kernel leaves
 * behind. An init container copies it from its own image into a volume, so the
 * operator's kernel image is used unchanged.
 */
import type { V1PodSecurityContext, V1PodSpec } from '@kubernetes/client-node';

import type { ArmadaConfig } from './config.js';
import { templateSpecFields } from './podtemplate.js';
import type { PodTemplate, ReservedNames } from './podtemplate.js';
import type { ComputeResources, CreateSandboxOptions } from './types.js';

/** Name of the kernel container in the pod. Also the prefix of its service port. */
export const KERNEL_CONTAINER = 'kernel';

/** Where the kernel container finds the agent: a volume the init container fills. */
export const AGENT_DIR = '/mh-agent';
export const AGENT_PATH = `${AGENT_DIR}/agent`;
export const AGENT_VOLUME = 'mh-agent';

/** The agent reads the hex SHA-256 of its bearer token from this variable. */
export const AGENT_TOKEN_HASH_ENV = 'MH_AGENT_TOKEN_SHA256';

/** The adapter's own names in the pod, which `ARMADA_POD_TEMPLATE_FILE` may not take. */
export const RESERVED_NAMES: ReservedNames = {
	volume: AGENT_VOLUME,
	mountPath: AGENT_DIR,
	env: AGENT_TOKEN_HASH_ENV,
	container: KERNEL_CONTAINER,
};

/** What the pod spec carries for the agent: never the token, only its hash. */
export interface AgentSpec {
	tokenSha256: string;
}

const DEFAULT_CPU = '1';
const DEFAULT_MEMORY = '2Gi';

/** Long enough for marimo to shut down cleanly, inside Armada's default 5m cap. */
const TERMINATION_GRACE_SECONDS = 30;

/** Copying one small binary needs next to nothing, but Armada insists it be stated. */
const AGENT_INSTALL_RESOURCES: Record<string, string> = { cpu: '100m', memory: '64Mi' };

const MI: number = 1024 ** 2;
const GI: number = 1024 ** 3;

/**
 * marimohub hands memory over in bytes. Kubernetes takes a byte count as is, but
 * `8Gi` is what an operator reads in Lookout and `kubectl`. marimohub's profiles
 * are whole `Mi` at least (`mem=<n><Mi|Gi|Ti>`); anything else stays bytes,
 * rounded up so a fraction is never refused.
 */
function memoryQuantity(bytes: number): string {
	if (bytes % GI === 0) return `${String(bytes / GI)}Gi`;
	if (bytes % MI === 0) return `${String(bytes / MI)}Mi`;
	return String(Math.ceil(bytes));
}

/** `A100:2` is two of that type, `A100` one. The type is upper-cased by marimohub. */
function parseGpu(gpu: string): { type: string; count: string } {
	const [type = '', count = '1'] = gpu.split(':');
	return { type: type.toUpperCase(), count };
}

function quantities(resources: ComputeResources | undefined): Record<string, string> {
	const requested: Record<string, string> = {
		cpu: resources?.cpu === undefined ? DEFAULT_CPU : String(resources.cpu),
		memory:
			resources?.memoryBytes === undefined ? DEFAULT_MEMORY : memoryQuantity(resources.memoryBytes),
	};

	// Armada schedules the count as an ordinary resource and adds the GPU
	// toleration itself; the type is placement, which `gpuNodeSelector` answers.
	if (resources?.gpu !== undefined && resources.gpu !== '') {
		requested['nvidia.com/gpu'] = parseGpu(resources.gpu).count;
	}

	return requested;
}

/**
 * Where a GPU of the requested type is, from `ARMADA_GPU_NODE_SELECTORS`, or
 * nothing when no GPU is asked for. A type the map does not name fails the
 * submission: `readConfig` already refuses a profile like that at startup, so
 * this is the backstop, and a pod on the wrong GPU is not an answer.
 */
function gpuNodeSelector(
	config: ArmadaConfig,
	resources: ComputeResources | undefined,
): Record<string, string> | undefined {
	if (resources?.gpu === undefined || resources.gpu === '') return undefined;
	const { type } = parseGpu(resources.gpu);
	const selector: Record<string, string> | undefined = config.gpuNodeSelectors[type];
	if (selector === undefined) {
		throw new Error(
			`GPU type ${type} has no node selector in ARMADA_GPU_NODE_SELECTORS, so a pod cannot be placed on it`,
		);
	}
	return selector;
}

/**
 * The pod-level `securityContext`, carrying only the ids that are configured,
 * or nothing when none is so the spec stays exactly what it was before these
 * existed. Pod-level, not container-level: the init container that copies the
 * agent must run with the same ids as the kernel container, or the copy is
 * owned by someone the kernel is not.
 */
function securityContext(config: ArmadaConfig): V1PodSecurityContext | undefined {
	const context: V1PodSecurityContext = {
		...(config.runAsUser === undefined ? {} : { runAsUser: config.runAsUser }),
		...(config.runAsGroup === undefined ? {} : { runAsGroup: config.runAsGroup }),
		...(config.fsGroup === undefined ? {} : { fsGroup: config.fsGroup }),
	};
	return Object.keys(context).length === 0 ? undefined : context;
}

export function buildPodSpec(
	config: ArmadaConfig,
	agent: AgentSpec,
	options?: CreateSandboxOptions,
): V1PodSpec {
	const resources: Record<string, string> = quantities(options?.resources);
	const nodeSelector: Record<string, string> | undefined = gpuNodeSelector(
		config,
		options?.resources,
	);
	const context: V1PodSecurityContext | undefined = securityContext(config);
	// The deployment's additions (`ARMADA_POD_TEMPLATE_FILE`) go after the
	// adapter's own entries; `readConfig` has refused any that would collide.
	const template: PodTemplate | undefined = config.podTemplate;

	return {
		restartPolicy: 'Never',
		terminationGracePeriodSeconds: TERMINATION_GRACE_SECONDS,
		activeDeadlineSeconds: config.maxLifetimeSeconds,
		...(config.priorityClassName === undefined
			? {}
			: { priorityClassName: config.priorityClassName }),
		// A plain selector: Armada rejects the preferred kind of node affinity, and
		// only matches labels the executor tracks (docs/DECISIONS.md).
		...(nodeSelector === undefined ? {} : { nodeSelector }),
		// The worker cluster pulls both images, so the credential is named here.
		...(config.imagePullSecrets.length === 0
			? {}
			: {
					imagePullSecrets: config.imagePullSecrets.map((name: string): { name: string } => ({
						name,
					})),
				}),
		...(context === undefined ? {} : { securityContext: context }),
		...templateSpecFields(template),
		volumes: [{ name: AGENT_VOLUME, emptyDir: {} }, ...(template?.volumes ?? [])],
		initContainers: [
			{
				name: 'agent-install',
				image: config.agentImage,
				// The agent copies itself, so its image holds nothing but the agent.
				command: ['/agent', 'install', AGENT_PATH],
				resources: { requests: AGENT_INSTALL_RESOURCES, limits: AGENT_INSTALL_RESOURCES },
				volumeMounts: [{ name: AGENT_VOLUME, mountPath: AGENT_DIR }],
			},
		],
		containers: [
			{
				name: KERNEL_CONTAINER,
				image: options?.image ?? config.image,
				// The agent is PID 1: it idles until marimohub sends a command,
				// and it reaps what a detached kernel leaves behind.
				command: [AGENT_PATH, '--port', String(config.agentPort)],
				env: [{ name: AGENT_TOKEN_HASH_ENV, value: agent.tokenSha256 }, ...(template?.env ?? [])],
				// Kubernetes lets `env` win over `envFrom`, so a referenced Secret or
				// ConfigMap cannot replace the agent's token hash.
				...(template === undefined || template.envFrom.length === 0
					? {}
					: { envFrom: template.envFrom }),
				// The kernel, the agent, then each surface marimohub may start
				// (`config.surfacePorts`): all of them earn an address this way.
				ports: [config.port, config.agentPort, ...config.surfacePorts].map(
					(port: number): { containerPort: number; protocol: string } => ({
						containerPort: port,
						protocol: 'TCP',
					}),
				),
				resources: { requests: resources, limits: resources },
				volumeMounts: [
					{ name: AGENT_VOLUME, mountPath: AGENT_DIR },
					...(template?.volumeMounts ?? []),
				],
			},
		],
	};
}

/**
 * Every port the pod declares, which is every port the job's service exposes.
 *
 * Armada only exposes a port the pod declares as a `containerPort`, and the
 * address event carries one entry per exposed port. So declaring a port here is
 * what earns it an address in that event: the kernel's, and the agent's.
 */
export function exposedPorts(spec: V1PodSpec): number[] {
	const ports: number[] = [];
	for (const container of spec.containers) {
		for (const port of container.ports ?? []) ports.push(port.containerPort);
	}
	return ports;
}
