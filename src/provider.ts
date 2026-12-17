import { ArmadaClient } from './armada.js';
import type { ActiveJob } from './armada.js';
import { AgentChannel } from './channel.js';
import type { AgentEndpoint, ControlChannel } from './channel.js';
import type { ArmadaConfig } from './config.js';
import { QueueDirectory } from './queues.js';
import { ArmadaSandbox } from './sandbox.js';
import type { Placements } from './sandbox.js';
import type { ActiveSandbox, CreateSandboxOptions, SandboxId, SandboxProvider } from './types.js';

export class ArmadaCompute implements SandboxProvider {
	private readonly armada: ArmadaClient;
	/** Which queue each sandbox is in, shared by every sandbox this provider makes. */
	private readonly queues: QueueDirectory;
	/** The job, pod and agent channel of each sandbox reached, shared the same way. */
	private readonly placements: Placements = new Map();

	/**
	 * Present only when `ARMADA_LOOKOUT_URL` is configured, because marimohub
	 * treats the optional members of `SandboxProvider` as capability flags:
	 * declaring a `listActive` we cannot answer would make every reconciliation
	 * sweep fail, where its absence makes reconciliation a clean no-op.
	 */
	readonly listActive?: () => Promise<ActiveSandbox[]>;

	/**
	 * Every pod declares the enabled surfaces' ports next to the kernel's and
	 * Armada exposes them all, so a second port has an address exactly when a
	 * surface is configured. marimohub refuses to start a surface otherwise.
	 *
	 * The profile flags are what make marimohub (0.4.13 onwards) offer compute
	 * profiles at all and pass their `resources` to `create`.
	 */
	readonly capabilities: { multiPort: boolean; computeProfiles: boolean; gpuProfiles: boolean };

	/**
	 * `notFound` is marimohub's factory for its own not-found error: a sandbox
	 * found gone is reported with it, so the session lifecycle recognises the
	 * loss and releases the notebook.
	 */
	constructor(
		private readonly config: ArmadaConfig,
		private readonly notFound: (message: string) => Error,
	) {
		this.armada = new ArmadaClient(config);
		this.capabilities = {
			multiPort: config.surfacePorts.length > 0,
			// CPU and memory become the kernel container's requests and limits.
			computeProfiles: true,
			// A GPU count alone would put an `A100` profile on any GPU node, so GPU
			// profiles are offered only once each type maps to a node selector.
			gpuProfiles: Object.keys(config.gpuNodeSelectors).length > 0,
		};
		// `findQueue` answers `undefined` by itself when Lookout is not configured.
		this.queues = new QueueDirectory(
			config,
			async (id: SandboxId, signal?: AbortSignal): Promise<string | undefined> =>
				this.armada.findQueue(id, signal),
		);
		if (config.lookoutUrl !== undefined) {
			// The reconciler destroys what this returns, addressing each sandbox by
			// id alone, so the queue each job was found in is remembered here for
			// that later `destroy` to cancel in.
			this.listActive = async (): Promise<ActiveSandbox[]> => {
				const jobs: ActiveJob[] = await this.armada.listActive();
				for (const job of jobs) this.queues.remember(job.id, job.queue);
				return jobs.map(({ queue: _queue, ...sandbox }: ActiveJob): ActiveSandbox => sandbox);
			};
		}
	}

	create(id: SandboxId, options?: CreateSandboxOptions): ArmadaSandbox {
		return new ArmadaSandbox(
			id,
			this.config,
			this.armada,
			openAgent,
			this.queues,
			this.placements,
			this.notFound,
			options,
			false, // attachOnly
		);
	}

	/**
	 * Strict attachment, which marimohub (0.4.16 onwards) needs before it saves
	 * an expired session's edits and reclaims its sandbox: the same sandbox as
	 * `create`, except that it reaches only a job that already exists. Without
	 * this method marimohub keeps such a session, its pod and its editor claim
	 * until the session's authorization runs out or an admin discards it.
	 *
	 * Warm pools stay off: marimohub needs a `warmPool` capability too, which
	 * this provider does not declare, so `MARIMOHUB_COMPUTE_WARM_POOL_ENABLED`
	 * is still refused at startup.
	 */
	connectExisting(id: SandboxId, options?: CreateSandboxOptions): ArmadaSandbox {
		return new ArmadaSandbox(
			id,
			this.config,
			this.armada,
			openAgent,
			this.queues,
			this.placements,
			this.notFound,
			options,
			true, // attachOnly
		);
	}

	/** Kernels are reached directly at their Armada ingress, so nothing is proxied. */
	async proxy(_request: Request): Promise<Response | null> {
		return null;
	}
}

/** Each sandbox reaches its own pod's agent, at the address Armada reported for it. */
function openAgent(endpoint: AgentEndpoint): ControlChannel {
	return new AgentChannel(endpoint);
}
