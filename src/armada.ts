/**
 * Placement half of the adapter: submit a job, follow its event stream, and
 * resolve where it landed.
 *
 * There is no official JS/TS Armada client (Go, Java, Scala, Python and .NET
 * only), so this talks to the grpc-gateway REST endpoints. The protos carry
 * `google.api.http` annotations, so every RPC has an HTTP form.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import type { V1PodSpec } from '@kubernetes/client-node';

import type {
	EventMessage,
	EventStreamLine,
	JobCancelRequest,
	JobFailedEvent,
	JobIngressInfoEvent,
	JobRunningEvent,
	JobSetRequest,
	JobStatusResponse,
	JobStatusUsingExternalJobUriRequest,
	JobSubmitRequest,
	JobSubmitRequestItem,
	JobSubmitResponse,
	JobSubmitResponseItem,
	LookoutFilter,
	LookoutGetJobsRequest,
	LookoutGetJobsResponse,
	LookoutJob,
} from './armada-types.js';
import { JOB_STATE } from './armada-types.js';
import { authorizationHeader } from './auth.js';
import type { ArmadaConfig, Exposure } from './config.js';
import { readNdjson } from './ndjson.js';
import { exposedPorts } from './podspec.js';
import type { ActiveSandbox, SandboxId } from './types.js';

/** Where a running job's pod lives, from `JobRunningEvent`. */
export interface PodLocation {
	clusterId: string;
	podName: string;
	podNamespace: string;
	nodeName?: string;
}

export interface SubmittedJob {
	jobId: string;
	jobSetId: string;
	/** Every later call about the job is addressed by queue and job set. */
	queue: string;
}

/** A live job as Lookout reports it: the sandbox, and the queue that holds it. */
export interface ActiveJob extends ActiveSandbox {
	queue: string;
}

/**
 * What a search for a sandbox's job found: a job to attach to, a job that has
 * finished, or no job at all. Armada could not be asked is none of these: that
 * rejects, since the answer is still unknown.
 */
export type JobLookup =
	| { found: 'live'; job: SubmittedJob }
	| { found: 'finished'; jobId: string }
	| { found: 'nothing' };

/** A gateway answer that is not a success, with its HTTP status. */
export class ArmadaHttpError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = 'ArmadaHttpError';
	}
}

/**
 * Statuses that say Armada could not be reached, not that it refused: a proxy
 * in front of the gateway answers 502 or 504 when the server is restarting or
 * silent for longer than its read timeout, and the gateway answers 503 for
 * gRPC's `Unavailable`.
 */
const UNREACHABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * Whether a failed request lost its way to Armada rather than got an answer.
 * fetch reports a lost connection as a TypeError. A timeout from
 * `AbortSignal.timeout` is a `TimeoutError` instead, and not one of these.
 */
function isUnreachable(error: unknown): error is Error {
	return (
		error instanceof TypeError ||
		(error instanceof ArmadaHttpError && UNREACHABLE_STATUSES.has(error.status))
	);
}

/**
 * Every Armada response type we read has only optional fields, so a JSON object
 * is structurally one of them. Checking that much and no more keeps the parse
 * honest without a schema validator: a field we read but the server stopped
 * sending is caught by `bun run check:armada-api`, not at runtime.
 */
function asObject(value: unknown, what: string): object {
	if (typeof value !== 'object' || value === null) {
		throw new Error(`Armada returned ${what} that is not a JSON object: ${JSON.stringify(value)}`);
	}
	return value;
}

/**
 * The kind of a job-set event about `jobId`: `queued`, `leased`, `pending` and
 * so on, the key the event sits under. Read for every kind, including those
 * `EventMessage` does not model, since only the name is used.
 */
function eventKind(message: EventMessage, jobId: string): string | undefined {
	for (const [kind, event] of Object.entries(message) as [string, unknown][]) {
		if (typeof event === 'object' && event !== null && 'jobId' in event && event.jobId === jobId) {
			return kind;
		}
	}
	return undefined;
}

/**
 * Event kinds that can arrive at any stage and so say nothing about where a job
 * is. A reprioritized job keeps whatever stage it was in.
 */
const STAGE_NEUTRAL_EVENTS: ReadonlySet<string> = new Set(['reprioritizing', 'reprioritized']);

/**
 * Where a job that never started got stuck, from the last event it reported.
 * The kinds are those Armada's event API sends before Running (v0.22.7,
 * `internal/server/event/conversion`).
 *
 * No event at all has two causes this cannot tell apart: the gateway answers a
 * watch request only with the job set's first event, so a set that has none yet
 * looks the same as a server that does not answer.
 */
function stuckAt(stage: string | undefined, queue: string): string {
	switch (stage) {
		case undefined:
			return 'Armada reported no event for it, or did not answer';
		case 'submitted':
		case 'queued':
			return `it is still waiting in queue ${queue}`;
		case 'leased':
			return 'it was scheduled, but the executor has not created its pod';
		case 'pending':
			return 'its pod exists but is not running; look for a slow or failing image pull or init container';
		// A failure that is not retryable ends the wait at once, so one seen here is.
		case 'failed':
			return `its last run failed, and Armada retries it from queue ${queue}`;
		case 'leaseReturned':
		case 'leaseExpired':
		case 'preempted':
			return `its last run ended (${stage}) and it is back in queue ${queue}`;
		default:
			return `its last event was ${stage}`;
	}
}

/**
 * The pause before asking Armada again. A watch stream on a queued job drops as
 * a matter of course: the job sends no events while it waits, and Node's fetch
 * ends a response body that sends nothing for 5 minutes, a proxy sooner. The
 * pause keeps a server that refuses connections from being asked in a tight
 * loop. A job search that finds nothing waits the same pause before it looks
 * again.
 */
const DEFAULT_RETRY_DELAY_MS = 1000;

/**
 * How many times a job search looks before it settles on "no job". The status
 * lookup lags a fresh submit by as long as Lookout's ingester does; the event
 * stream lags it by a moment, and the later looks are for that moment.
 */
const JOB_SEARCH_ATTEMPTS = 3;

/**
 * How long each read of a job search may take. A status answer is small and an
 * event replay short even for an old session (a utilisation event every few
 * minutes), but a server that stalls must not hold a search forever.
 */
const SEARCH_READ_TIMEOUT_MS = 30 * 1000;

/**
 * Event kinds after which a job never runs again. A failure the scheduler
 * marks `retryable` is followed by another run, so it is not among them.
 */
function endsJob(kind: string, event: object): boolean {
	if (kind === 'succeeded' || kind === 'cancelled') return true;
	return kind === 'failed' && !('retryable' in event && event.retryable === true);
}

/** The ingress event lands around Running, so by expose time it usually replays. */
const DEFAULT_INGRESS_TIMEOUT_MS = 60 * 1000;

/**
 * The finished-job check is a shortcut ahead of the wait for Running, so a
 * status read that stalls must give up soon and let that wait go on.
 */
const DEFAULT_STATUS_TIMEOUT_MS = 5 * 1000;

/**
 * Annotation marking a job as this installation's, set at submit and filtered
 * on by `listActive` and `findQueue`. Its value is the default queue name
 * (`ARMADA_QUEUE`), which names one marimohub installation however many queues
 * its owner map spreads jobs over, so enumeration does not depend on the map
 * of the day and two installations sharing an Armada never see each other's
 * sandboxes. Job annotations land on the pod too, so the mark is visible from
 * Lookout and from Kubernetes alike.
 */
export const SANDBOX_MARK = 'marimohub/sandbox';

/**
 * Annotation naming the compute profile a sandbox's resources came from, so
 * usage can be grouped by profile. The key is the one marimohub's kubernetes
 * adapter writes on its pods (marimo-team/marimohub#770), so one query covers
 * pods from either adapter. Only marimohub 0.7.3 and later passes the name.
 */
export const COMPUTE_PROFILE_ANNOTATION = 'hub.marimo.io/compute-profile';

/** Lookout job states meaning "this sandbox is alive or on its way". */
const ACTIVE_JOB_STATES: string[] = ['QUEUED', 'LEASED', 'PENDING', 'RUNNING'];

/**
 * Job states after which no pod runs and none will. `UNKNOWN` is not among
 * them: the server knows the job but not its state, and attaching to it finds
 * out the same way it does for a live one.
 */
const FINISHED_JOB_STATES: ReadonlySet<number> = new Set([
	JOB_STATE.SUCCEEDED,
	JOB_STATE.FAILED,
	JOB_STATE.PREEMPTED,
	JOB_STATE.CANCELLED,
	JOB_STATE.REJECTED,
]);

/**
 * What a sandbox's jobs say about it, from each job's id and whatever tells
 * whether it has finished; `undefined` when there is no job. The set holds one
 * job, as `clientId` dedupes the submit. Should it ever hold more, a live one
 * wins, and job ids are ULIDs, so of several the greatest is the newest.
 */
function newestJob<T>(
	jobs: Record<string, T>,
	finished: (value: T) => boolean,
	sandboxId: SandboxId,
	queue: string,
): JobLookup | undefined {
	const entries: [string, T][] = Object.entries(jobs).toSorted(
		([a]: [string, T], [b]: [string, T]): number => (a < b ? -1 : a > b ? 1 : 0),
	);
	const live: string | undefined = entries.findLast(
		([, value]: [string, T]): boolean => !finished(value),
	)?.[0];
	if (live !== undefined) {
		return { found: 'live', job: { jobId: live, jobSetId: sandboxId, queue } };
	}
	const last: string | undefined = entries.at(-1)?.[0];
	return last === undefined ? undefined : { found: 'finished', jobId: last };
}

/** Lookout page size; more active kernels than this loops rather than truncates. */
const LIST_ACTIVE_PAGE = 500;

export class ArmadaClient {
	constructor(
		private readonly config: ArmadaConfig,
		/** The pause before Armada is asked again; tests shorten it. */
		private readonly retryDelayMs: number = DEFAULT_RETRY_DELAY_MS,
	) {}

	/**
	 * Headers for every call to the gateway.
	 *
	 * Authorization is resolved per request rather than at construction, so a
	 * token file that is rotated under us is picked up without a restart.
	 */
	async requestHeaders(): Promise<Record<string, string>> {
		const authorization: string | undefined = await authorizationHeader(this.config.auth);
		return {
			'content-type': 'application/json',
			...(authorization === undefined ? {} : { authorization }),
		};
	}

	/**
	 * Submit one job for a sandbox.
	 *
	 * The sandbox id is used three times over, each for a different reason:
	 * `clientId` so a resubmit dedupes instead of starting a second kernel,
	 * `jobSetId` so this sandbox's events are their own stream, and
	 * `externalJobUri` because it is the only way to find the job again later.
	 *
	 * The queue is the caller's choice (`src/queues.ts`) and travels with the
	 * returned job, since every later call is addressed by it.
	 */
	async submit(
		sandboxId: SandboxId,
		podSpec: V1PodSpec,
		queue: string,
		computeProfile?: string,
	): Promise<SubmittedJob> {
		const ports: number[] = exposedPorts(podSpec);
		const expose: Exposure = this.config.expose;
		// Either way the executor reports one address per port in the same event.
		// An Ingress needs a service behind it, and Armada creates that itself: a
		// ClusterIP one, since a headless service (Armada's default) leaves the
		// ingress controller to resolve pod IPs on its own.
		const exposure: Pick<JobSubmitRequestItem, 'ingress' | 'services'> =
			expose.kind === 'ingress'
				? {
						ingress: [
							{
								ports,
								tlsEnabled: expose.tls,
								...(expose.certName === undefined ? {} : { certName: expose.certName }),
								useClusterIP: true,
								...(Object.keys(expose.annotations).length === 0
									? {}
									: { annotations: expose.annotations }),
							},
						],
					}
				: { services: [{ type: 'NodePort', ports }] };
		const request: JobSubmitRequest = {
			queue,
			jobSetId: sandboxId,
			jobRequestItems: [
				{
					clientId: sandboxId,
					externalJobUri: sandboxId,
					namespace: this.config.namespace,
					podSpec,
					...(Object.keys(this.config.podLabels).length === 0
						? {}
						: { labels: this.config.podLabels }),
					// A retry would hand the user an empty kernel wearing their session's
					// name, so fail terminally and let marimohub offer the retry. The
					// sandbox mark is what `listActive` filters on: a queue may hold jobs
					// that are not marimohub's, and enumeration feeds a reconciler that
					// destroys what it does not recognise, so only marked jobs may appear.
					// The operator's annotations go first: `readConfig` refuses our keys,
					// and ours win regardless.
					annotations: {
						...this.config.podAnnotations,
						'armadaproject.io/failFast': 'true',
						[SANDBOX_MARK]: this.config.queue,
						...(computeProfile === undefined || computeProfile === ''
							? {}
							: { [COMPUTE_PROFILE_ANNOTATION]: computeProfile }),
					},
					...exposure,
				},
			],
		};

		const response: JobSubmitResponse = await this.postJson('/v1/job/submit', request);
		const item: JobSubmitResponseItem | undefined = response.jobResponseItems?.[0];
		if (item?.error !== undefined && item.error !== '') {
			throw new Error(`Armada rejected the job for sandbox ${sandboxId}: ${item.error}`);
		}
		if (item?.jobId === undefined || item.jobId === '') {
			throw new Error(`Armada returned no job id for sandbox ${sandboxId}`);
		}
		return { jobId: item.jobId, jobSetId: sandboxId, queue };
	}

	/**
	 * Block until the job reaches Running, returning where its pod landed.
	 *
	 * Terminal failures arrive on the same stream, so we react to them rather than
	 * waiting out the timeout with no explanation. A failure marked `retryable` is
	 * the scheduler saying another run follows, so it is not the end.
	 *
	 * The wait is `ARMADA_START_TIMEOUT_SECONDS` unless the caller passes one.
	 * Running out of it names the last event the job reported, which tells a job
	 * still in its queue from one whose pod will not start.
	 *
	 * `onStage` hears each event kind that says where the job is (`queued`,
	 * `leased`, `pending`, `running` and so on), as it arrives, replayed ones
	 * included.
	 */
	async waitForRunning(
		job: SubmittedJob,
		timeoutMs: number = this.config.startTimeoutSeconds * 1000,
		onStage?: (stage: string) => void,
	): Promise<PodLocation> {
		const signal: AbortSignal = AbortSignal.timeout(timeoutMs);
		// The kind of the last event about the job that says where it is.
		let stage: string | undefined;
		try {
			return await this.followUntilRunning(job, signal, (kind: string) => {
				if (STAGE_NEUTRAL_EVENTS.has(kind)) return;
				stage = kind;
				onStage?.(kind);
			});
		} catch (error) {
			if (signal.aborted) {
				throw new Error(
					`Armada job ${job.jobId} did not start running within ${String(timeoutMs / 1000)}s (ARMADA_START_TIMEOUT_SECONDS): ${stuckAt(stage, job.queue)}`,
					{ cause: error },
				);
			}
			throw error;
		}
	}

	/**
	 * The wait can outlast a single response: when the stream ends or drops
	 * before the job runs, or Armada cannot be reached to reopen it, it is opened
	 * again after the last message read, so no event is lost or seen twice.
	 */
	private async followUntilRunning(
		job: SubmittedJob,
		signal: AbortSignal,
		onEvent: (kind: string) => void,
	): Promise<PodLocation> {
		const path: string = `/v1/job-set/${encodeURIComponent(job.queue)}/${encodeURIComponent(job.jobSetId)}`;
		let cursor: string | undefined;
		// The failure to reach Armada since it last answered, so a wait that runs
		// out while Armada is unreachable says so rather than naming a stage.
		let lastDrop: Error | undefined;

		// oxlint-disable no-await-in-loop -- each reopened stream resumes where the last one stopped
		for (;;) {
			const request: JobSetRequest = {
				queue: job.queue,
				id: job.jobSetId,
				watch: true,
				errorIfMissing: false,
				...(cursor === undefined ? {} : { fromMessageId: cursor }),
			};
			try {
				const response: Response = await this.post(path, request, signal);
				lastDrop = undefined;
				if (response.body === null) throw new Error(`Armada returned no event stream for ${path}`);

				for await (const value of readNdjson(response.body)) {
					const line: EventStreamLine = asObject(value, 'an event stream line');
					if (line.error !== undefined) {
						throw new Error(`Armada event stream failed: ${line.error.message ?? 'unknown error'}`);
					}
					if (line.result?.id !== undefined) cursor = line.result.id;

					const message: EventMessage | undefined = line.result?.message;
					if (message === undefined) continue;

					// An end is thrown before the observer hears of it, so a caller
					// never reports a final failure as a retry.
					const failed: JobFailedEvent | undefined = message.failed;
					if (failed !== undefined && failed.jobId === job.jobId && failed.retryable !== true) {
						throw new Error(
							`Armada job ${job.jobId} failed: ${failed.reason ?? 'no reason given'}`,
						);
					}

					if (message.cancelled !== undefined && message.cancelled.jobId === job.jobId) {
						throw new Error(`Armada job ${job.jobId} was cancelled before it started`);
					}

					const kind: string | undefined = eventKind(message, job.jobId);
					if (kind !== undefined) onEvent(kind);

					const running: JobRunningEvent | undefined = message.running;
					if (running !== undefined && running.jobId === job.jobId) {
						return {
							clusterId: running.clusterId ?? '',
							podName: running.podName ?? '',
							podNamespace: running.podNamespace ?? this.config.namespace,
							...(running.nodeName === undefined ? {} : { nodeName: running.nodeName }),
						};
					}
				}
			} catch (error) {
				if (signal.aborted) throw lastDrop ?? error;
				// Anything but a failure to reach Armada is an answer, and it ends the wait.
				if (!isUnreachable(error)) throw error;
				lastDrop = error;
			}
			try {
				await sleep(this.retryDelayMs, undefined, { signal });
			} catch {
				// sleep rejects with its own AbortError; the reason is the timeout.
				throw lastDrop ?? signal.reason;
			}
		}
		// oxlint-enable no-await-in-loop
	}

	/**
	 * The address Armada assigned for a container port, from
	 * `JobIngressInfoEvent`: `hostIP:nodePort` for a NodePort service, the rule
	 * host for an Ingress. The stream replays existing messages before watching,
	 * so an address reported before this call resolves without waiting.
	 *
	 * The event carries every exposed port at once, so an event for our job that
	 * lacks the asked-for port is a configuration error, not something to wait
	 * out.
	 */
	async ingressAddress(
		job: SubmittedJob,
		port: number,
		timeoutMs: number = DEFAULT_INGRESS_TIMEOUT_MS,
	): Promise<string> {
		const request: JobSetRequest = {
			queue: job.queue,
			id: job.jobSetId,
			watch: true,
			errorIfMissing: false,
		};
		const path: string = `/v1/job-set/${encodeURIComponent(job.queue)}/${encodeURIComponent(job.jobSetId)}`;
		const response: Response = await this.post(path, request, AbortSignal.timeout(timeoutMs));
		if (response.body === null) throw new Error(`Armada returned no event stream for ${path}`);

		for await (const value of readNdjson(response.body)) {
			const line: EventStreamLine = asObject(value, 'an event stream line');
			if (line.error !== undefined) {
				throw new Error(`Armada event stream failed: ${line.error.message ?? 'unknown error'}`);
			}

			const message: EventMessage | undefined = line.result?.message;
			if (message === undefined) continue;

			const info: JobIngressInfoEvent | undefined = message.ingressInfo;
			if (info !== undefined && info.jobId === job.jobId) {
				const address: string | undefined = info.ingressAddresses?.[String(port)];
				if (address !== undefined && address !== '') return address;
				const known: string = Object.keys(info.ingressAddresses ?? {}).join(', ');
				throw new Error(
					`Armada reported no address for port ${String(port)} of job ${job.jobId}; it exposes: ${known === '' ? 'nothing' : known}`,
				);
			}

			const failed: JobFailedEvent | undefined = message.failed;
			if (failed !== undefined && failed.jobId === job.jobId && failed.retryable !== true) {
				throw new Error(`Armada job ${job.jobId} failed: ${failed.reason ?? 'no reason given'}`);
			}

			if (message.cancelled !== undefined && message.cancelled.jobId === job.jobId) {
				throw new Error(`Armada job ${job.jobId} was cancelled`);
			}
		}

		throw new Error(
			`Armada event stream ended before job ${job.jobId} reported an ingress address`,
		);
	}

	/**
	 * `ingressAddress` as a URL. The scheme is the submit's to choose, since the
	 * submit is what decided whether the address is a NodePort on the cluster
	 * network or an Ingress hostname with or without a certificate.
	 */
	async portUrl(job: SubmittedJob, port: number): Promise<string> {
		const address: string = await this.ingressAddress(job, port);
		if (address.includes('://')) return address;
		const expose: Exposure = this.config.expose;
		const scheme: string = expose.kind === 'ingress' && expose.tls ? 'https' : 'http';
		return `${scheme}://${address}`;
	}

	async cancel(job: SubmittedJob): Promise<void> {
		const request: JobCancelRequest = {
			queue: job.queue,
			jobSetId: job.jobSetId,
			jobId: job.jobId,
		};
		await this.post('/v1/job/cancel', request);
	}

	/**
	 * Cancel every job in a set, for a sandbox this process never submitted.
	 *
	 * The reconciler addresses sandboxes by id alone, and a job set id is a
	 * sandbox id, so no job lookup is needed: a cancel with no job id is
	 * explicitly redirected to CancelJobSet by the server
	 * (`internal/server/submit/submit.go:170`). Cancelling a set that no longer
	 * exists (or never did) is a no-op, not an error.
	 */
	async cancelSet(jobSetId: string, queue: string): Promise<void> {
		const request: JobCancelRequest = { queue, jobSetId };
		await this.post('/v1/job/cancel', request);
	}

	/**
	 * Whether a sandbox's job set still holds a job Armada has not ended, read
	 * from the event stream. That stream records a cancel within a moment, while
	 * the status lookup and Lookout wait for their ingester, so this is the
	 * place to confirm a cancel took. A set with no events has no job, live or
	 * otherwise: never submitted, or long since pruned.
	 *
	 * Rejects when Armada cannot be asked, since then the answer is not known.
	 */
	async hasLiveJob(
		sandboxId: SandboxId,
		queue: string,
		signal: AbortSignal = AbortSignal.timeout(SEARCH_READ_TIMEOUT_MS),
	): Promise<boolean> {
		const ended: Record<string, boolean> = await this.lastEvents(sandboxId, queue, signal);
		return Object.values(ended).some((done: boolean): boolean => !done);
	}

	/**
	 * Whether the status lookup lists a job of the sandbox that has not
	 * finished. It lags a fresh submit and a cancel by as long as Lookout's
	 * ingester does, but it keeps a live job for as long as the job lives,
	 * where the event stream of a job that has been quiet for Armada's event
	 * retention (two weeks by default) is gone.
	 *
	 * Rejects when Armada cannot be asked, since then the answer is not known.
	 */
	async listsLiveJob(
		sandboxId: SandboxId,
		queue: string,
		signal: AbortSignal = AbortSignal.timeout(SEARCH_READ_TIMEOUT_MS),
	): Promise<boolean> {
		const states: Record<string, number> = await this.jobStates(sandboxId, queue, signal);
		return Object.values(states).some((state: number): boolean => !FINISHED_JOB_STATES.has(state));
	}

	/**
	 * Wait until {@link hasLiveJob} says no job is left, for at most
	 * `timeoutMs`. Resolves whether it saw the end; a look that does not reach
	 * Armada, or runs out of time, counts as not yet, so a short outage only
	 * uses up the wait. Any other failure is an answer, and rejects.
	 */
	async awaitNoLiveJob(sandboxId: SandboxId, queue: string, timeoutMs: number): Promise<boolean> {
		const deadline: number = Date.now() + timeoutMs;
		// oxlint-disable no-await-in-loop -- each look waits for the one before it
		for (;;) {
			const left: number = Math.max(1, Math.min(SEARCH_READ_TIMEOUT_MS, deadline - Date.now()));
			const live: boolean = await this.hasLiveJob(
				sandboxId,
				queue,
				AbortSignal.timeout(left),
			).catch((error: unknown): boolean => {
				if (isUnreachable(error) || (error instanceof Error && error.name === 'TimeoutError'))
					return true;
				throw error;
			});
			if (!live) return true;
			if (Date.now() + this.retryDelayMs >= deadline) return false;
			await sleep(this.retryDelayMs);
		}
		// oxlint-enable no-await-in-loop
	}

	/**
	 * The sandbox's job, found without submitting anything, which is how
	 * attaching tells a sandbox that is gone from one that is there.
	 *
	 * The first place to look is the status lookup by the `externalJobUri` the
	 * submit set to the sandbox id, the one the server keys by something we
	 * choose (`GetJobStatusUsingExternalJobUri`). It answers from the database
	 * Lookout's ingester fills, so a job is missing from it until the ingester
	 * catches up, for as long as the ingester is behind. Missing is therefore not
	 * gone: a sandbox reported gone has its unsaved edits dropped by marimohub,
	 * which captures them only from a sandbox that is there. So an empty answer
	 * is checked against the job set's event stream, which a separate ingester
	 * fills within a moment of the submit. Only when both have nothing, a few
	 * times over, is there no job.
	 *
	 * Neither can hold nothing for a live job for long: Lookout prunes only
	 * finished jobs. Both hold nothing for a sandbox whose submit never got
	 * through, and for one whose finished job has since been pruned, so a search
	 * for those ends rather than waits for a job that will never come.
	 *
	 * Rejects when Armada cannot be asked, since then the answer is not known.
	 */
	async findJob(sandboxId: SandboxId, queue: string): Promise<JobLookup> {
		// oxlint-disable no-await-in-loop -- each look waits out the lag of the one before
		for (let attempt: number = 1; ; attempt++) {
			const listed: JobLookup | undefined = newestJob(
				await this.jobStates(sandboxId, queue, AbortSignal.timeout(SEARCH_READ_TIMEOUT_MS)),
				(state: number): boolean => FINISHED_JOB_STATES.has(state),
				sandboxId,
				queue,
			);
			if (listed !== undefined) return listed;
			const seen: JobLookup | undefined = newestJob(
				await this.lastEvents(sandboxId, queue),
				(finished: boolean): boolean => finished,
				sandboxId,
				queue,
			);
			if (seen !== undefined) return seen;
			if (attempt === JOB_SEARCH_ATTEMPTS) return { found: 'nothing' };
			await sleep(this.retryDelayMs);
		}
		// oxlint-enable no-await-in-loop
	}

	/**
	 * Every job in a sandbox's job set, each with whether its last event ended
	 * it, read from the event stream without watching, so the response ends at
	 * the last message there is. An empty set answers with no messages.
	 */
	private async lastEvents(
		sandboxId: SandboxId,
		queue: string,
		signal: AbortSignal = AbortSignal.timeout(SEARCH_READ_TIMEOUT_MS),
	): Promise<Record<string, boolean>> {
		const request: JobSetRequest = { queue, id: sandboxId, watch: false, errorIfMissing: false };
		const path: string = `/v1/job-set/${encodeURIComponent(queue)}/${encodeURIComponent(sandboxId)}`;
		const response: Response = await this.post(path, request, signal);
		if (response.body === null) throw new Error(`Armada returned no event stream for ${path}`);

		const ended: Record<string, boolean> = {};
		for await (const value of readNdjson(response.body)) {
			const line: EventStreamLine = asObject(value, 'an event stream line');
			if (line.error !== undefined) {
				throw new Error(`Armada event stream failed: ${line.error.message ?? 'unknown error'}`);
			}
			for (const [kind, event] of Object.entries(line.result?.message ?? {}) as [
				string,
				unknown,
			][]) {
				if (typeof event !== 'object' || event === null) continue;
				if (!('jobId' in event) || typeof event.jobId !== 'string') continue;
				// An ended job stays ended, whatever event trails its end.
				ended[event.jobId] = ended[event.jobId] === true || endsJob(kind, event);
			}
		}
		return ended;
	}

	/**
	 * Whether the server says this job has finished, so that no pod runs for it
	 * and none ever will. A submit for a sandbox whose job has finished is
	 * deduped on `clientId` to that same job, and its event stream replays the
	 * old `Running` before the end, so this is what keeps a waiter from going on
	 * to an agent that is long gone.
	 *
	 * A job the server does not list yet is not finished: this reads what
	 * Lookout's ingester has written, which lags a fresh submit.
	 * Rejects when the server has not answered within `timeoutMs`.
	 */
	async isFinished(
		job: SubmittedJob,
		timeoutMs: number = DEFAULT_STATUS_TIMEOUT_MS,
	): Promise<boolean> {
		const states: Record<string, number> = await this.jobStates(
			job.jobSetId,
			job.queue,
			AbortSignal.timeout(timeoutMs),
		);
		const state: number | undefined = states[job.jobId];
		return state !== undefined && FINISHED_JOB_STATES.has(state);
	}

	/** Every job of a sandbox's job set with its state, by the `externalJobUri` the submit set. */
	private async jobStates(
		sandboxId: SandboxId,
		queue: string,
		signal?: AbortSignal,
	): Promise<Record<string, number>> {
		const request: JobStatusUsingExternalJobUriRequest = {
			queue,
			jobset: sandboxId,
			externalJobUri: sandboxId,
		};
		const response: JobStatusResponse = await this.postJson(
			'/v1/job/statusUsingExternalJobUri',
			request,
			signal,
		);
		return response.jobStates ?? {};
	}

	/**
	 * Which queue holds a sandbox's job, asked of Lookout by job set, for a
	 * sandbox this process never submitted and has not enumerated
	 * (`src/queues.ts`). `undefined` when no live or finished job carries the set
	 * and the mark, or when Lookout is not configured; rejects when Lookout
	 * cannot be asked, or has not answered by `signal`, which the directory
	 * turns into a `QueueUnknownError`.
	 */
	async findQueue(
		jobSetId: SandboxId,
		signal: AbortSignal = AbortSignal.timeout(SEARCH_READ_TIMEOUT_MS),
	): Promise<string | undefined> {
		const lookout: string | undefined = this.config.lookoutUrl;
		if (lookout === undefined) return undefined;
		const jobs: LookoutJob[] = await this.lookoutJobs(
			lookout,
			[{ field: 'jobSet', value: jobSetId, match: 'exact' }],
			{ field: 'submitted', direction: 'DESC' },
			0,
			1,
			signal,
		);
		const queue: string | undefined = jobs[0]?.queue;
		return queue === undefined || queue === '' ? undefined : queue;
	}

	/**
	 * One page of Lookout's job list, always scoped by the {@link SANDBOX_MARK}
	 * annotation carrying this installation's name: the reconciler destroys
	 * what `listActive` returns, and Lookout sees every queue of every tenant,
	 * so an unmarked answer would cancel strangers' work on the next sweep.
	 */
	private async lookoutJobs(
		lookout: string,
		filters: LookoutFilter[],
		order: LookoutGetJobsRequest['order'],
		skip: number,
		take: number,
		signal?: AbortSignal,
	): Promise<LookoutJob[]> {
		const request: LookoutGetJobsRequest = {
			filters: [
				...filters,
				{ field: SANDBOX_MARK, value: this.config.queue, match: 'exact', isAnnotation: true },
			],
			order,
			skip,
			take,
		};
		const response: object = await this.postJsonTo(lookout, '/api/v1/jobs', request, signal);
		return (response as LookoutGetJobsResponse).jobs ?? [];
	}

	/**
	 * Every sandbox with a live job, for marimohub's reconciler.
	 *
	 * Asked of Lookout, not the Armada server, because the server has no "list
	 * the jobs I own" call at all. Lookout is the component that
	 * aggregates jobs across every executor cluster, so this needs no cluster
	 * inventory, and it sees jobs still QUEUED, which have no pod anywhere yet.
	 * The answer is scoped by the mark alone, not by queue: a job is this
	 * installation's wherever the owner map of the day put it, or a map since
	 * retired. Each job comes back with its queue, so a sandbox found here can
	 * be cancelled without another lookup; a job Lookout reports without one is
	 * skipped rather than guessed at.
	 */
	async listActive(): Promise<ActiveJob[]> {
		const lookout: string | undefined = this.config.lookoutUrl;
		if (lookout === undefined) {
			throw new Error('listActive needs ARMADA_LOOKOUT_URL, which is not configured');
		}

		// Keyed by job set so a set holding several jobs (ours hold one) appears
		// once. Insertion order is submission order, per `order` below.
		const sandboxes: Map<string, ActiveJob> = new Map();
		for (let skip = 0; ; skip += LIST_ACTIVE_PAGE) {
			// oxlint-disable-next-line no-await-in-loop -- each page's fullness decides whether another exists
			const jobs: LookoutJob[] = await this.lookoutJobs(
				lookout,
				[{ field: 'state', value: ACTIVE_JOB_STATES, match: 'anyOf' }],
				{ field: 'submitted', direction: 'ASC' },
				skip,
				LIST_ACTIVE_PAGE,
			);
			for (const job of jobs) {
				if (job.jobSet === undefined || job.jobSet === '') continue;
				if (job.queue === undefined || job.queue === '') continue;
				sandboxes.set(job.jobSet, {
					id: job.jobSet,
					queue: job.queue,
					...(job.submitted === undefined ? {} : { createdAt: job.submitted }),
				});
			}
			if (jobs.length < LIST_ACTIVE_PAGE) return [...sandboxes.values()];
		}
	}

	private async post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
		return this.postTo(this.config.url, path, body, signal);
	}

	private async postTo(
		base: string,
		path: string,
		body: unknown,
		signal?: AbortSignal,
	): Promise<Response> {
		const response: Response = await fetch(`${base.replace(/\/$/, '')}${path}`, {
			method: 'POST',
			headers: await this.requestHeaders(),
			body: JSON.stringify(body),
			...(signal === undefined ? {} : { signal }),
		});

		if (!response.ok) {
			// The gateway puts the useful part in the body, not the status text.
			const detail: string = (await response.text()).trim();
			throw new ArmadaHttpError(
				`Armada ${path} failed (${response.status}): ${detail === '' ? response.statusText : detail}`,
				response.status,
			);
		}
		return response;
	}

	private async postJson(path: string, body: unknown, signal?: AbortSignal): Promise<object> {
		const response: Response = await this.post(path, body, signal);
		return asObject(await response.json(), `a response to ${path}`);
	}

	private async postJsonTo(
		base: string,
		path: string,
		body: unknown,
		signal?: AbortSignal,
	): Promise<object> {
		const response: Response = await this.postTo(base, path, body, signal);
		return asObject(await response.json(), `a response to ${path}`);
	}
}
