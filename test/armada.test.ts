import { afterEach, describe, expect, it } from 'bun:test';
import { ArmadaClient } from '../src/armada.js';
import type { ActiveJob, JobLookup, PodLocation, SubmittedJob } from '../src/armada.js';
import { readConfig } from '../src/config.js';
import type { ArmadaConfig } from '../src/config.js';
import { buildPodSpec } from '../src/podspec.js';
import type { AgentSpec } from '../src/podspec.js';
import type { ActiveSandbox } from '../src/types.js';

const agent: AgentSpec = { tokenSha256: 'ab'.repeat(32) };

const env: Record<string, string> = {
	ARMADA_URL: 'http://armada.example.com/',
	ARMADA_QUEUE: 'marimohub',
	ARMADA_NAMESPACE: 'kernels',
	MARIMOHUB_COMPUTE_IMAGE: 'ghcr.io/example/marimo-sandbox:latest',
	ARMADA_AGENT_IMAGE: 'ghcr.io/example/kernel-agent:1',
	ARMADA_AGENT_TOKEN_SECRET: 'test-secret-of-at-least-32-characters',
	ARMADA_AUTH_TOKEN: 'secret',
};

const config: ArmadaConfig = readConfig(env);

interface Call {
	url: string;
	headers: Record<string, string>;
	body: unknown;
}

/** The rejection reason as a string, so failures assert on the message plainly. */
async function rejection(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		return String(error);
	}
	throw new Error('expected the call to reject, it resolved');
}

const calls: Call[] = [];
const realFetch: typeof fetch = globalThis.fetch;

/** Records the request and answers with `response`. */
function stubFetch(
	response: Response | ((init?: RequestInit) => Response | Promise<Response>),
): void {
	const stub: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = async (
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const url: string =
			input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
		const body: BodyInit | null | undefined = init?.body;
		calls.push({
			url,
			// Headers normalises the casing, which is what a server would see too.
			headers: Object.fromEntries(new Headers(init?.headers).entries()),
			body: typeof body === 'string' ? JSON.parse(body) : undefined,
		});
		return typeof response === 'function' ? response(init) : response;
	};

	// fetch carries statics a plain function does not, so keep the real ones.
	globalThis.fetch = Object.assign(stub, { preconnect: realFetch.preconnect });
}

/** A server that never answers: each request ends only when its signal aborts. */
async function stalledFetch(_input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	return new Promise<Response>(
		(_resolve: (response: Response) => void, reject: (reason: unknown) => void) => {
			const signal: AbortSignal | null | undefined = init?.signal;
			if (signal === undefined || signal === null) return;
			signal.addEventListener('abort', () => {
				reject(signal.reason);
			});
		},
	);
}

function stubStalledFetch(): void {
	globalThis.fetch = Object.assign(stalledFetch, { preconnect: realFetch.preconnect });
}

/**
 * A watch stream that sends `messages` and then stays open, as the gateway does
 * while a job waits: the response ends only when the request's signal aborts.
 */
function stubOpenStream(...messages: readonly object[]): void {
	const stub: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = async (
		_input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const signal: AbortSignal | null | undefined = init?.signal;
		const body: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({
			start(controller: ReadableStreamDefaultController<Uint8Array>): void {
				for (const message of messages) {
					controller.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
				}
				signal?.addEventListener('abort', () => {
					controller.error(signal.reason);
				});
			},
		});
		return new Response(body);
	};
	globalThis.fetch = Object.assign(stub, { preconnect: realFetch.preconnect });
}

/**
 * A watch stream that sends `messages` and then drops, the way Node's fetch
 * ends a response body that has been silent for 5 minutes.
 */
function droppedStream(...messages: readonly object[]): Response {
	const lines: string[] = messages.map((message: object) => `${JSON.stringify(message)}\n`);
	// Pulled one line at a time, since an error discards whatever is still queued.
	const body: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({
		pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
			const line: string | undefined = lines.shift();
			if (line === undefined) controller.error(new TypeError('terminated'));
			else controller.enqueue(new TextEncoder().encode(line));
		},
	});
	return new Response(body);
}

/** An ndjson event stream, the shape the gateway sends for a streaming RPC. */
function eventStream(...messages: readonly object[]): Response {
	return new Response(messages.map((message: object) => JSON.stringify(message)).join('\n'));
}

afterEach(() => {
	globalThis.fetch = realFetch;
	calls.length = 0;
});

describe('submit', () => {
	it('uses the sandbox id as client id, job set and external uri', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));

		const job: SubmittedJob = await new ArmadaClient(config).submit(
			'sandbox-7',
			buildPodSpec(config, agent),
			'marimohub',
		);

		expect(job).toEqual({ jobId: 'job-1', jobSetId: 'sandbox-7', queue: 'marimohub' });
		expect(calls[0]?.url).toBe('http://armada.example.com/v1/job/submit');
		expect(calls[0]?.headers['authorization']).toBe('Bearer secret');

		expect(calls[0]?.body).toMatchObject({
			queue: 'marimohub',
			jobSetId: 'sandbox-7',
			jobRequestItems: [
				{
					clientId: 'sandbox-7',
					externalJobUri: 'sandbox-7',
					namespace: 'kernels',
					// A retried kernel would be an empty process wearing the session's name.
					annotations: { 'armadaproject.io/failFast': 'true' },
					// The kernel's port and the agent's, so the address event carries both.
					services: [{ type: 'NodePort', ports: [config.port, config.agentPort] }],
				},
			],
		});
	});

	it('records the compute profile marimohub names, under the annotation its kubernetes adapter uses', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));

		await new ArmadaClient(config).submit(
			'sandbox-7',
			buildPodSpec(config, agent),
			'marimohub',
			'gpu-large',
		);

		expect(calls[0]?.body).toMatchObject({
			jobRequestItems: [{ annotations: { 'hub.marimo.io/compute-profile': 'gpu-large' } }],
		});
	});

	it('carries no compute profile annotation when marimohub names none', async () => {
		stubFetch((): Response => Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));

		await new ArmadaClient(config).submit('sandbox-7', buildPodSpec(config, agent), 'marimohub');
		await new ArmadaClient(config).submit(
			'sandbox-8',
			buildPodSpec(config, agent),
			'marimohub',
			'',
		);

		expect(JSON.stringify(calls.map((call: Call): unknown => call.body))).not.toContain(
			'compute-profile',
		);
	});

	it('carries no labels unless told to', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));

		await new ArmadaClient(config).submit('sandbox-7', buildPodSpec(config, agent), 'marimohub');

		expect(JSON.stringify(calls[0]?.body)).not.toContain('"labels"');
	});

	it('puts the configured labels and annotations on the job, next to its own mark', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));
		const taggedConfig: ArmadaConfig = readConfig({
			...env,
			ARMADA_POD_LABELS: '{"team": "quant"}',
			ARMADA_POD_ANNOTATIONS: '{"example.com/owner": "quant@example.com"}',
		});

		await new ArmadaClient(taggedConfig).submit(
			'sandbox-7',
			buildPodSpec(taggedConfig, agent),
			'marimohub',
		);

		expect(calls[0]?.body).toMatchObject({
			jobRequestItems: [
				{
					labels: { team: 'quant' },
					annotations: {
						'example.com/owner': 'quant@example.com',
						'armadaproject.io/failFast': 'true',
						'marimohub/sandbox': 'marimohub',
					},
				},
			],
		});
	});

	it('asks for an Ingress instead under ARMADA_EXPOSE=ingress', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));
		const ingressConfig: ArmadaConfig = readConfig({
			...env,
			ARMADA_EXPOSE: 'ingress',
			ARMADA_INGRESS_CERT_NAME: 'kernels-',
			ARMADA_INGRESS_ANNOTATIONS: '{"nginx.ingress.kubernetes.io/proxy-read-timeout":"3600"}',
		});

		await new ArmadaClient(ingressConfig).submit(
			'sandbox-7',
			buildPodSpec(ingressConfig, agent),
			'marimohub',
		);

		expect(JSON.stringify(calls[0]?.body)).not.toContain('"services"');
		expect(calls[0]?.body).toMatchObject({
			jobRequestItems: [
				{
					ingress: [
						{
							ports: [config.port, config.agentPort],
							tlsEnabled: true,
							certName: 'kernels-',
							// Armada's default is headless, which leaves nothing for a rule to route to.
							useClusterIP: true,
							annotations: { 'nginx.ingress.kubernetes.io/proxy-read-timeout': '3600' },
						},
					],
				},
			],
		});
	});

	it('omits the certificate name and annotations it was not given', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));
		const ingressConfig: ArmadaConfig = readConfig({
			...env,
			ARMADA_EXPOSE: 'ingress',
			ARMADA_INGRESS_TLS: 'false',
		});

		await new ArmadaClient(ingressConfig).submit(
			'sandbox-7',
			buildPodSpec(ingressConfig, agent),
			'marimohub',
		);

		const body: string = JSON.stringify(calls[0]?.body);
		expect(body).not.toContain('certName');
		expect(body).not.toContain('annotations":{"nginx');
		expect(calls[0]?.body).toMatchObject({
			jobRequestItems: [
				{
					ingress: [
						{ ports: [config.port, config.agentPort], tlsEnabled: false, useClusterIP: true },
					],
				},
			],
		});
	});

	it('reports a per-item rejection, which arrives inside a 200', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ error: 'queue does not exist' }] }));

		const message: string = await rejection(
			new ArmadaClient(config).submit('s', buildPodSpec(config, agent), 'marimohub'),
		);
		expect(message).toContain('queue does not exist');
	});

	it('surfaces the gateway error body, not just the status', async () => {
		stubFetch(new Response('no such queue', { status: 404 }));

		const message: string = await rejection(
			new ArmadaClient(config).submit('s', buildPodSpec(config, agent), 'marimohub'),
		);
		expect(message).toContain('(404): no such queue');
	});
});

describe('waitForRunning', () => {
	const job: SubmittedJob = { jobId: 'job-1', jobSetId: 'sandbox-7', queue: 'marimohub' };

	it('returns where the pod landed', async () => {
		stubFetch(
			eventStream(
				{ result: { id: '1', message: { submitted: { jobId: 'job-1' } } } },
				{
					result: {
						id: '2',
						message: {
							running: {
								jobId: 'job-1',
								clusterId: 'cluster-a',
								podName: 'armada-job-1-0',
								podNamespace: 'kernels',
								nodeName: 'node-3',
							},
						},
					},
				},
			),
		);

		const pod: PodLocation = await new ArmadaClient(config).waitForRunning(job);

		expect(pod).toEqual({
			clusterId: 'cluster-a',
			podName: 'armada-job-1-0',
			podNamespace: 'kernels',
			nodeName: 'node-3',
		});
		expect(calls[0]?.url).toBe('http://armada.example.com/v1/job-set/marimohub/sandbox-7');
		expect(calls[0]?.body).toEqual({
			queue: 'marimohub',
			id: 'sandbox-7',
			watch: true,
			errorIfMissing: false,
		});
	});

	it('passes each stage event to the caller, leaving out the stage-neutral ones', async () => {
		stubFetch(
			eventStream(
				{ result: { id: '1', message: { queued: { jobId: 'job-1' } } } },
				{ result: { id: '2', message: { reprioritized: { jobId: 'job-1' } } } },
				{ result: { id: '3', message: { leased: { jobId: 'job-2' } } } },
				{ result: { id: '4', message: { pending: { jobId: 'job-1' } } } },
				{ result: { id: '5', message: { running: { jobId: 'job-1' } } } },
			),
		);
		const stages: string[] = [];

		await new ArmadaClient(config).waitForRunning(job, undefined, (stage: string): void => {
			stages.push(stage);
		});

		expect(stages).toEqual(['queued', 'pending', 'running']);
	});

	it('throws a final failure without passing it on as a stage', async () => {
		stubFetch(
			eventStream(
				{ result: { id: '1', message: { queued: { jobId: 'job-1' } } } },
				{ result: { id: '2', message: { failed: { jobId: 'job-1', reason: 'bad spec' } } } },
			),
		);
		const stages: string[] = [];

		const outcome: Promise<string> = rejection(
			new ArmadaClient(config).waitForRunning(job, undefined, (stage: string): void => {
				stages.push(stage);
			}),
		);

		expect(await outcome).toContain('bad spec');
		expect(stages).toEqual(['queued']);
	});

	it('throws a cancellation without passing it on as a stage', async () => {
		stubFetch(
			eventStream(
				{ result: { id: '1', message: { queued: { jobId: 'job-1' } } } },
				{ result: { id: '2', message: { cancelled: { jobId: 'job-1' } } } },
			),
		);
		const stages: string[] = [];

		const outcome: Promise<string> = rejection(
			new ArmadaClient(config).waitForRunning(job, undefined, (stage: string): void => {
				stages.push(stage);
			}),
		);

		expect(await outcome).toContain('was cancelled before it started');
		expect(stages).toEqual(['queued']);
	});

	it('fails immediately on a terminal failure rather than waiting out the timeout', async () => {
		stubFetch(
			eventStream({
				result: { id: '1', message: { failed: { jobId: 'job-1', reason: 'image pull failed' } } },
			}),
		);

		expect(await rejection(new ArmadaClient(config).waitForRunning(job))).toContain(
			'image pull failed',
		);
	});

	it('keeps waiting through a retryable failure, since another run follows', async () => {
		stubFetch(
			eventStream(
				{
					result: {
						id: '1',
						message: { failed: { jobId: 'job-1', reason: 'node died', retryable: true } },
					},
				},
				{
					result: {
						id: '2',
						message: {
							running: { jobId: 'job-1', clusterId: 'cluster-b', podName: 'armada-job-1-0' },
						},
					},
				},
			),
		);

		const pod: PodLocation = await new ArmadaClient(config).waitForRunning(job);
		expect(pod.clusterId).toBe('cluster-b');
	});

	it('ignores events belonging to another job', async () => {
		stubOpenStream({
			result: { id: '1', message: { running: { jobId: 'other', clusterId: 'cluster-x' } } },
		});

		expect(await rejection(new ArmadaClient(config).waitForRunning(job, 50))).toContain(
			'Armada reported no event for it',
		);
	});

	it('reopens a dropped stream after the last message it read', async () => {
		const responses: (() => Response)[] = [
			(): Response =>
				droppedStream({ result: { id: '2', message: { queued: { jobId: 'job-1' } } } }),
			(): Response =>
				eventStream({
					result: { id: '3', message: { running: { jobId: 'job-1', clusterId: 'cluster-c' } } },
				}),
		];
		stubFetch(() => responses[calls.length - 1]?.() ?? eventStream());

		const pod: PodLocation = await new ArmadaClient(config, 10).waitForRunning(job, 1000);

		expect(pod.clusterId).toBe('cluster-c');
		expect(calls).toHaveLength(2);
		expect(calls[1]?.body).toEqual({
			queue: 'marimohub',
			id: 'sandbox-7',
			watch: true,
			errorIfMissing: false,
			fromMessageId: '2',
		});
	});

	it('reopens a stream that ended, after the last message it read', async () => {
		const responses: (() => Response)[] = [
			(): Response => eventStream({ result: { id: '4', message: { queued: { jobId: 'job-1' } } } }),
			(): Response =>
				eventStream({
					result: { id: '5', message: { running: { jobId: 'job-1', clusterId: 'cluster-d' } } },
				}),
		];
		stubFetch(() => responses[calls.length - 1]?.() ?? eventStream());

		const pod: PodLocation = await new ArmadaClient(config, 10).waitForRunning(job, 1000);

		expect(pod.clusterId).toBe('cluster-d');
		expect(calls).toHaveLength(2);
		expect(calls[1]?.body).toMatchObject({ fromMessageId: '4' });
	});

	it('reopens a stream that dropped before its first message from the start', async () => {
		const responses: (() => Response)[] = [
			(): Response => droppedStream(),
			(): Response =>
				eventStream({
					result: { id: '1', message: { running: { jobId: 'job-1', clusterId: 'cluster-e' } } },
				}),
		];
		stubFetch(() => responses[calls.length - 1]?.() ?? eventStream());

		const pod: PodLocation = await new ArmadaClient(config, 10).waitForRunning(job, 1000);

		expect(pod.clusterId).toBe('cluster-e');
		expect(calls).toHaveLength(2);
		expect(calls[1]?.body).not.toHaveProperty('fromMessageId');
	});

	it('gives the timeout as the cause when it runs out during the pause', async () => {
		stubFetch(() => eventStream({ result: { id: '1', message: { queued: { jobId: 'job-1' } } } }));

		const error: unknown = await new ArmadaClient(config, 1000).waitForRunning(job, 50).then(
			(): undefined => undefined,
			(reason: unknown): unknown => reason,
		);

		expect(String(error)).toContain('still waiting in queue marimohub');
		expect(error instanceof Error ? String(error.cause) : '').toContain('TimeoutError');
	});

	it('keeps the stage of a dropped stream for the timeout message', async () => {
		const responses: (() => Response)[] = [
			(): Response =>
				droppedStream({ result: { id: '1', message: { pending: { jobId: 'job-1' } } } }),
		];
		stubFetch(
			async (init?: RequestInit): Promise<Response> =>
				responses[calls.length - 1]?.() ?? stalledFetch('', init),
		);

		expect(await rejection(new ArmadaClient(config, 10).waitForRunning(job, 200))).toContain(
			'its pod exists but is not running',
		);
	});

	it('gives the last failed connection as the cause when Armada stops answering', async () => {
		stubFetch((): Response => {
			if (calls.length === 1) {
				return droppedStream({ result: { id: '1', message: { queued: { jobId: 'job-1' } } } });
			}
			throw new TypeError('fetch failed');
		});

		const error: unknown = await new ArmadaClient(config, 10).waitForRunning(job, 200).then(
			(): undefined => undefined,
			(reason: unknown): unknown => reason,
		);

		expect(String(error)).toContain('still waiting in queue marimohub');
		expect(error instanceof Error ? String(error.cause) : '').toBe('TypeError: fetch failed');
	});

	it('gives the timeout as the cause once Armada answers again', async () => {
		stubFetch(async (init?: RequestInit): Promise<Response> => {
			if (calls.length === 1) {
				return droppedStream({ result: { id: '1', message: { queued: { jobId: 'job-1' } } } });
			}
			// Answered, and then open with nothing to say until the wait ends.
			const signal: AbortSignal | null | undefined = init?.signal;
			const body: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({
				start(controller: ReadableStreamDefaultController<Uint8Array>): void {
					signal?.addEventListener('abort', () => {
						controller.error(signal.reason);
					});
				},
			});
			return new Response(body);
		});

		const error: unknown = await new ArmadaClient(config, 10).waitForRunning(job, 200).then(
			(): undefined => undefined,
			(reason: unknown): unknown => reason,
		);

		expect(String(error)).toContain('still waiting in queue marimohub');
		expect(error instanceof Error ? String(error.cause) : '').toContain('TimeoutError');
	});

	it('reopens after a proxy times out the reopen, with the same cursor', async () => {
		// Behind a proxy with a read timeout: the watch drops while the job is
		// queued, and the reopen, which sends nothing until there is a new event,
		// gets a 504 from the proxy before Running arrives on the next one.
		const responses: (() => Response)[] = [
			(): Response =>
				droppedStream({ result: { id: '2', message: { queued: { jobId: 'job-1' } } } }),
			(): Response => new Response('upstream request timeout', { status: 504 }),
			(): Response =>
				eventStream({
					result: { id: '3', message: { running: { jobId: 'job-1', clusterId: 'cluster-f' } } },
				}),
		];
		stubFetch(() => responses[calls.length - 1]?.() ?? eventStream());

		const pod: PodLocation = await new ArmadaClient(config, 10).waitForRunning(job, 1000);

		expect(pod.clusterId).toBe('cluster-f');
		expect(calls).toHaveLength(3);
		expect(calls[1]?.body).toMatchObject({ fromMessageId: '2' });
		expect(calls[2]?.body).toMatchObject({ fromMessageId: '2' });
	});

	it('retries 502 and 503 like a 504, and gives the last one as the cause when time runs out', async () => {
		stubFetch((): Response => {
			if (calls.length === 1) {
				return droppedStream({ result: { id: '1', message: { queued: { jobId: 'job-1' } } } });
			}
			const status: number = calls.length % 2 === 0 ? 502 : 503;
			return new Response('unavailable', { status });
		});

		const error: unknown = await new ArmadaClient(config, 10).waitForRunning(job, 200).then(
			(): undefined => undefined,
			(reason: unknown): unknown => reason,
		);

		expect(String(error)).toContain('still waiting in queue marimohub');
		expect(error instanceof Error ? String(error.cause) : '').toMatch(/failed \(50[23]\)/);
		expect(calls.length).toBeGreaterThan(3);
	});

	it('does not reopen a stream the server refused', async () => {
		stubFetch(() => new Response('permission denied', { status: 403 }));

		expect(await rejection(new ArmadaClient(config).waitForRunning(job))).toContain(
			'failed (403): permission denied',
		);
		expect(calls).toHaveLength(1);
	});

	it('reports a stream-level error', async () => {
		stubFetch(eventStream({ error: { message: 'jobset not found' } }));

		expect(await rejection(new ArmadaClient(config).waitForRunning(job))).toContain(
			'jobset not found',
		);
	});

	it('names where a job that never starts got stuck', async () => {
		stubOpenStream(
			{ result: { id: '1', message: { submitted: { jobId: 'job-1' } } } },
			{ result: { id: '2', message: { queued: { jobId: 'job-1' } } } },
		);

		const message: string = await rejection(new ArmadaClient(config).waitForRunning(job, 50));

		expect(message).toContain('job-1 did not start running within 0.05s');
		expect(message).toContain('ARMADA_START_TIMEOUT_SECONDS');
		expect(message).toContain('still waiting in queue marimohub');
	});

	it('takes the stage from the latest event of its own job only', async () => {
		stubOpenStream(
			{ result: { id: '1', message: { pending: { jobId: 'job-1' } } } },
			{ result: { id: '2', message: { queued: { jobId: 'other' } } } },
		);

		expect(await rejection(new ArmadaClient(config).waitForRunning(job, 50))).toContain(
			'its pod exists but is not running',
		);
	});

	it('keeps the stage through a reprioritization, which can come at any stage', async () => {
		stubOpenStream(
			{ result: { id: '1', message: { pending: { jobId: 'job-1' } } } },
			{ result: { id: '2', message: { reprioritized: { jobId: 'job-1' } } } },
		);

		expect(await rejection(new ArmadaClient(config).waitForRunning(job, 50))).toContain(
			'its pod exists but is not running',
		);
	});

	it('names a retried failure as such', async () => {
		stubOpenStream({
			result: {
				id: '1',
				message: { failed: { jobId: 'job-1', reason: 'node died', retryable: true } },
			},
		});

		expect(await rejection(new ArmadaClient(config).waitForRunning(job, 50))).toContain(
			'its last run failed, and Armada retries it from queue marimohub',
		);
	});

	it('says so when no event came', async () => {
		stubStalledFetch();

		expect(await rejection(new ArmadaClient(config).waitForRunning(job, 50))).toContain(
			'Armada reported no event for it, or did not answer',
		);
	});

	it('waits ARMADA_START_TIMEOUT_SECONDS by default', async () => {
		stubStalledFetch();
		const short: ArmadaConfig = readConfig({ ...env, ARMADA_START_TIMEOUT_SECONDS: '1' });

		const started: number = Date.now();
		const message: string = await rejection(new ArmadaClient(short).waitForRunning(job));

		expect(message).toContain('within 1s');
		expect(Date.now() - started).toBeLessThan(5000);
	});
});

describe('ingressAddress', () => {
	const job: SubmittedJob = { jobId: 'job-1', jobSetId: 'sandbox-7', queue: 'marimohub' };

	it('returns the address Armada assigned for the port', async () => {
		stubFetch(
			eventStream(
				{ result: { id: '1', message: { running: { jobId: 'job-1' } } } },
				{
					result: {
						id: '2',
						message: {
							ingressInfo: {
								jobId: 'job-1',
								ingressAddresses: { '2718': '172.18.0.3:31234', '8080': 'other' },
							},
						},
					},
				},
			),
		);

		const address: string = await new ArmadaClient(config).ingressAddress(job, 2718);

		expect(address).toBe('172.18.0.3:31234');
		expect(calls[0]?.url).toBe('http://armada.example.com/v1/job-set/marimohub/sandbox-7');
	});

	it('names the ports the job does expose when ours is not among them', async () => {
		stubFetch(
			eventStream({
				result: {
					id: '1',
					message: { ingressInfo: { jobId: 'job-1', ingressAddresses: { '8080': 'other' } } },
				},
			}),
		);

		const message: string = await rejection(new ArmadaClient(config).ingressAddress(job, 2718));
		expect(message).toContain('no address for port 2718');
		expect(message).toContain('8080');
	});

	it('ignores another job and reports a stream that ends without an answer', async () => {
		stubFetch(
			eventStream({
				result: {
					id: '1',
					message: { ingressInfo: { jobId: 'other', ingressAddresses: { '2718': 'x' } } },
				},
			}),
		);

		expect(await rejection(new ArmadaClient(config).ingressAddress(job, 2718))).toContain(
			'ended before job job-1 reported an ingress address',
		);
	});

	it('fails fast when the job is cancelled instead of waiting out the timeout', async () => {
		stubFetch(eventStream({ result: { id: '1', message: { cancelled: { jobId: 'job-1' } } } }));

		expect(await rejection(new ArmadaClient(config).ingressAddress(job, 2718))).toContain(
			'was cancelled',
		);
	});
});

describe('portUrl', () => {
	const job: SubmittedJob = { jobId: 'job-1', jobSetId: 'sandbox-7', queue: 'marimohub' };

	function addressEvent(address: string): void {
		stubFetch(
			eventStream({
				result: {
					id: '1',
					message: { ingressInfo: { jobId: 'job-1', ingressAddresses: { '2718': address } } },
				},
			}),
		);
	}

	it('is plain http to a NodePort address', async () => {
		addressEvent('172.18.0.3:31234');
		expect(await new ArmadaClient(config).portUrl(job, 2718)).toBe('http://172.18.0.3:31234');
	});

	it('is https to an Ingress hostname when its TLS is on', async () => {
		addressEvent('kernel-2718-armada-job-1-0.kernels.example.com');
		const ingress: ArmadaClient = new ArmadaClient(
			readConfig({ ...env, ARMADA_EXPOSE: 'ingress' }),
		);
		expect(await ingress.portUrl(job, 2718)).toBe(
			'https://kernel-2718-armada-job-1-0.kernels.example.com',
		);
	});

	it('is http to an Ingress hostname when its TLS is off', async () => {
		addressEvent('kernel-2718-armada-job-1-0.kernels.example.com');
		const ingress: ArmadaClient = new ArmadaClient(
			readConfig({ ...env, ARMADA_EXPOSE: 'ingress', ARMADA_INGRESS_TLS: 'false' }),
		);
		expect(await ingress.portUrl(job, 2718)).toBe(
			'http://kernel-2718-armada-job-1-0.kernels.example.com',
		);
	});

	it('keeps a scheme the address already carries', async () => {
		addressEvent('https://already.example.com');
		expect(await new ArmadaClient(config).portUrl(job, 2718)).toBe('https://already.example.com');
	});
});

describe('cancel', () => {
	it('cancels the job by queue, job set and id', async () => {
		stubFetch(Response.json({ cancelledIds: ['job-1'] }));

		await new ArmadaClient(config).cancel({
			jobId: 'job-1',
			jobSetId: 'sandbox-7',
			queue: 'marimohub',
		});

		expect(calls[0]?.url).toBe('http://armada.example.com/v1/job/cancel');
		expect(calls[0]?.body).toEqual({
			queue: 'marimohub',
			jobSetId: 'sandbox-7',
			jobId: 'job-1',
		});
	});

	it('cancels a whole set with no job id, which the server routes to CancelJobSet', async () => {
		stubFetch(Response.json({}));

		await new ArmadaClient(config).cancelSet('sandbox-7', 'marimohub');

		expect(calls[0]?.body).toEqual({ queue: 'marimohub', jobSetId: 'sandbox-7' });
	});
});

describe('hasLiveJob', () => {
	it('reads the job set from the event stream, without watching', async () => {
		stubFetch(eventStream({ result: { id: '1', message: { running: { jobId: 'job-1' } } } }));

		expect(await new ArmadaClient(config).hasLiveJob('sb-one', 'team-a')).toBe(true);
		expect(calls[0]?.url).toBe('http://armada.example.com/v1/job-set/team-a/sb-one');
		expect(calls[0]?.body).toEqual({
			queue: 'team-a',
			id: 'sb-one',
			watch: false,
			errorIfMissing: false,
		});
	});

	it('has none once every job ended, or when the set holds no events', async () => {
		const client: ArmadaClient = new ArmadaClient(config);
		stubFetch(
			eventStream(
				{ result: { id: '1', message: { running: { jobId: 'job-1' } } } },
				{ result: { id: '2', message: { cancelled: { jobId: 'job-1' } } } },
			),
		);
		expect(await client.hasLiveJob('sb-one', 'team-a')).toBe(false);

		stubFetch(eventStream());
		expect(await client.hasLiveJob('sb-one', 'team-a')).toBe(false);
	});

	it('rejects when the stream reports an error, as the answer is not known', async () => {
		stubFetch(eventStream({ error: { message: 'redis down' } }));

		expect(await rejection(new ArmadaClient(config).hasLiveJob('sb-one', 'team-a'))).toContain(
			'redis down',
		);
	});
});

describe('listsLiveJob', () => {
	it('reads the status lookup, and counts only a job that has not finished', async () => {
		const client: ArmadaClient = new ArmadaClient(config);
		// States arrive as the enum's numbers: 2 is RUNNING, 9 CANCELLED.
		stubFetch(Response.json({ jobStates: { 'job-1': 9, 'job-2': 2 } }));
		expect(await client.listsLiveJob('sb-one', 'team-a')).toBe(true);
		expect(calls[0]?.url).toBe('http://armada.example.com/v1/job/statusUsingExternalJobUri');

		stubFetch(Response.json({ jobStates: { 'job-1': 9 } }));
		expect(await client.listsLiveJob('sb-one', 'team-a')).toBe(false);

		stubFetch(Response.json({}));
		expect(await client.listsLiveJob('sb-one', 'team-a')).toBe(false);
	});
});

describe('awaitNoLiveJob', () => {
	it('looks again until the cancel shows, and says it saw the end', async () => {
		const answers: (() => Response)[] = [
			(): Response =>
				eventStream({ result: { id: '1', message: { running: { jobId: 'job-1' } } } }),
			(): Response => new Response('unavailable', { status: 503 }),
			(): Response =>
				eventStream(
					{ result: { id: '1', message: { running: { jobId: 'job-1' } } } },
					{ result: { id: '2', message: { cancelled: { jobId: 'job-1' } } } },
				),
		];
		stubFetch((): Response => answers.shift()?.() ?? eventStream());

		expect(await new ArmadaClient(config, 1).awaitNoLiveJob('sb-one', 'team-a', 5000)).toBe(true);
		expect(calls).toHaveLength(3);
	});

	it('rejects on an answer that is not a lost connection, rather than wait it out', async () => {
		stubFetch((): Response => new Response('denied', { status: 401 }));

		expect(
			await rejection(new ArmadaClient(config, 1).awaitNoLiveJob('sb-one', 'team-a', 5000)),
		).toContain('401');
		expect(calls).toHaveLength(1);
	});

	it('gives up at the deadline and says the job is still there', async () => {
		stubFetch((): Response =>
			eventStream({ result: { id: '1', message: { running: { jobId: 'job-1' } } } }),
		);

		expect(await new ArmadaClient(config, 5).awaitNoLiveJob('sb-one', 'team-a', 30)).toBe(false);
		expect(calls.length).toBeGreaterThan(1);
	});
});

const lookoutConfig: ArmadaConfig = readConfig({
	ARMADA_URL: 'http://armada.example.com/',
	ARMADA_QUEUE: 'marimohub',
	ARMADA_LOOKOUT_URL: 'http://lookout.example.com',
	MARIMOHUB_COMPUTE_IMAGE: 'ghcr.io/example/marimo-sandbox:latest',
	ARMADA_AGENT_IMAGE: 'ghcr.io/example/kernel-agent:1',
	ARMADA_AGENT_TOKEN_SECRET: 'test-secret-of-at-least-32-characters',
});

/** A full-or-partial Lookout page of jobs, for the pagination test. */
function lookoutPage(start: number, count: number): Response {
	return Response.json({
		jobs: Array.from({ length: count }, (_: unknown, n: number) => ({
			jobSet: `sb-${String(start + n)}`,
			queue: 'marimohub',
		})),
	});
}

describe('listActive', () => {
	it("asks Lookout for active jobs carrying this installation's mark, whatever their queue", async () => {
		stubFetch(
			Response.json({
				jobs: [
					{
						jobId: 'job-1',
						jobSet: 'sb-one',
						queue: 'marimohub',
						state: 'RUNNING',
						submitted: '2026-09-02T12:00:00Z',
					},
					{ jobId: 'job-2', jobSet: 'sb-two', queue: 'team-a', state: 'QUEUED' },
				],
			}),
		);

		const active: ActiveJob[] = await new ArmadaClient(lookoutConfig).listActive();

		expect(calls[0]?.url).toBe('http://lookout.example.com/api/v1/jobs');
		// No queue filter: the mark's value is the default queue name, which
		// names the installation across every queue its map ever used.
		expect(calls[0]?.body).toEqual({
			filters: [
				{ field: 'state', value: ['QUEUED', 'LEASED', 'PENDING', 'RUNNING'], match: 'anyOf' },
				{ field: 'marimohub/sandbox', value: 'marimohub', match: 'exact', isAnnotation: true },
			],
			order: { field: 'submitted', direction: 'ASC' },
			skip: 0,
			take: 500,
		});
		// A QUEUED job has no pod anywhere yet, but its sandbox is on its way and
		// must not look reapable, so it is in the list, with no createdAt to give.
		expect(active).toEqual([
			{ id: 'sb-one', queue: 'marimohub', createdAt: '2026-09-02T12:00:00Z' },
			{ id: 'sb-two', queue: 'team-a' },
		]);
	});

	it('skips a job Lookout reports without a queue rather than guess one', async () => {
		stubFetch(
			Response.json({
				jobs: [
					{ jobId: 'job-1', jobSet: 'sb-one', state: 'RUNNING' },
					{ jobId: 'job-2', jobSet: 'sb-two', queue: 'team-a', state: 'RUNNING' },
				],
			}),
		);

		expect(await new ArmadaClient(lookoutConfig).listActive()).toEqual([
			{ id: 'sb-two', queue: 'team-a' },
		]);
	});

	it('pages until a page comes back short', async () => {
		let requests = 0;
		stubFetch((): Response => (requests++ === 0 ? lookoutPage(0, 500) : lookoutPage(500, 1)));

		const active: ActiveSandbox[] = await new ArmadaClient(lookoutConfig).listActive();

		expect(calls).toHaveLength(2);
		expect(calls[1]?.body).toMatchObject({ skip: 500 });
		expect(active).toHaveLength(501);
	});

	it('rejects with the missing variable when Lookout is not configured', async () => {
		expect(await rejection(new ArmadaClient(config).listActive())).toContain('ARMADA_LOOKOUT_URL');
	});
});

describe('findQueue', () => {
	it('asks Lookout for the marked job set and returns its queue', async () => {
		stubFetch(Response.json({ jobs: [{ jobId: 'job-1', jobSet: 'sb-one', queue: 'team-a' }] }));

		expect(await new ArmadaClient(lookoutConfig).findQueue('sb-one')).toBe('team-a');
		expect(calls[0]?.url).toBe('http://lookout.example.com/api/v1/jobs');
		expect(calls[0]?.body).toEqual({
			filters: [
				{ field: 'jobSet', value: 'sb-one', match: 'exact' },
				{ field: 'marimohub/sandbox', value: 'marimohub', match: 'exact', isAnnotation: true },
			],
			order: { field: 'submitted', direction: 'DESC' },
			skip: 0,
			take: 1,
		});
	});

	it('is undefined for a job set Lookout does not know, and without Lookout at all', async () => {
		stubFetch(Response.json({ jobs: [] }));
		expect(await new ArmadaClient(lookoutConfig).findQueue('sb-none')).toBeUndefined();
		expect(await new ArmadaClient(config).findQueue('sb-none')).toBeUndefined();
		expect(calls).toHaveLength(1);
	});

	it('gives up on a Lookout that does not answer when the signal says so', async () => {
		stubStalledFetch();

		expect(
			await rejection(new ArmadaClient(lookoutConfig).findQueue('sb-one', AbortSignal.timeout(20))),
		).toContain('TimeoutError');
	});
});

describe('findJob', () => {
	const statusUrl: string = 'http://armada.example.com/v1/job/statusUsingExternalJobUri';

	/** Answers the status lookup and the event read, each from its own queue of answers. */
	function stubSearch(statuses: (() => Response)[], events: (() => Response)[]): void {
		stubFetch(
			(): Response =>
				(calls.at(-1)?.url === statusUrl ? statuses.shift() : events.shift())?.() ??
				Response.json({}),
		);
	}

	it('looks the job up by the external uri the submit set, in the queue it was given', async () => {
		// States arrive as the enum's numbers, as the gateway sends them: 2 is RUNNING.
		stubFetch(Response.json({ jobStates: { 'job-1': 2 } }));

		const lookup: JobLookup = await new ArmadaClient(config).findJob('sb-one', 'team-a');
		expect(lookup).toEqual({
			found: 'live',
			job: { jobId: 'job-1', jobSetId: 'sb-one', queue: 'team-a' },
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(statusUrl);
		expect(calls[0]?.body).toEqual({
			queue: 'team-a',
			jobset: 'sb-one',
			externalJobUri: 'sb-one',
		});
	});

	it('reports a set of only finished jobs as finished, without reading events', async () => {
		// SUCCEEDED, FAILED, PREEMPTED, CANCELLED, REJECTED.
		stubFetch(Response.json({ jobStates: { a: 3, b: 4, c: 8, d: 9, e: 10 } }));

		expect(await new ArmadaClient(config).findJob('sb-done', 'marimohub')).toEqual({
			found: 'finished',
			jobId: 'e',
		});
		expect(calls).toHaveLength(1);
	});

	it('counts every other state as a job to attach to, QUEUED (0) and UNKNOWN included', async () => {
		const client: ArmadaClient = new ArmadaClient(config);
		for (const state of [0, 1, 2, 5, 6, 7]) {
			stubFetch(Response.json({ jobStates: { 'job-1': state } }));
			// oxlint-disable-next-line no-await-in-loop -- one stubbed answer per state
			expect(await client.findJob('sb-one', 'marimohub')).toMatchObject({ found: 'live' });
		}
	});

	it('takes the newest unfinished job should a set ever hold several', async () => {
		stubFetch(
			Response.json({
				jobStates: { '01m4t4aaaa': 9, '01m4t4cccc': 2, '01m4t4bbbb': 2, '01m4t4dddd': 3 },
			}),
		);
		expect(await new ArmadaClient(config).findJob('sb-one', 'marimohub')).toMatchObject({
			job: { jobId: '01m4t4cccc' },
		});
	});

	it('finds a job the status lookup does not list yet in the event stream', async () => {
		stubSearch(
			[(): Response => Response.json({})],
			[
				(): Response =>
					eventStream(
						{ result: { id: '1', message: { submitted: { jobId: 'job-1' } } } },
						{ result: { id: '2', message: { queued: { jobId: 'job-1' } } } },
					),
			],
		);

		expect(await new ArmadaClient(config, 1).findJob('sb-one', 'team-a')).toEqual({
			found: 'live',
			job: { jobId: 'job-1', jobSetId: 'sb-one', queue: 'team-a' },
		});
		expect(calls).toHaveLength(2);
		expect(calls[1]?.url).toBe('http://armada.example.com/v1/job-set/team-a/sb-one');
		expect(calls[1]?.body).toEqual({
			queue: 'team-a',
			id: 'sb-one',
			watch: false,
			errorIfMissing: false,
		});
	});

	it('reads a job the events show ended as finished, and one Armada will run again as live', async () => {
		const client: ArmadaClient = new ArmadaClient(config, 1);
		const endings: [object, JobLookup['found']][] = [
			[{ succeeded: { jobId: 'job-1' } }, 'finished'],
			[{ cancelled: { jobId: 'job-1' } }, 'finished'],
			[{ failed: { jobId: 'job-1', reason: 'OOMKilled' } }, 'finished'],
			[{ failed: { jobId: 'job-1', retryable: true } }, 'live'],
		];
		for (const [message, found] of endings) {
			stubSearch(
				[(): Response => Response.json({})],
				[
					(): Response =>
						eventStream(
							{ result: { id: '1', message: { running: { jobId: 'job-1' } } } },
							{ result: { id: '2', message } },
							// Whatever trails an end does not bring the job back.
							{ result: { id: '3', message: { reprioritized: { jobId: 'job-1' } } } },
						),
				],
			);
			// oxlint-disable-next-line no-await-in-loop -- one stubbed answer per ending
			expect(await client.findJob('sb-one', 'marimohub')).toMatchObject({ found });
		}
	});

	it('looks again when neither place has the job yet, and finds it once it is listed', async () => {
		stubSearch(
			[
				(): Response => Response.json({}),
				(): Response => Response.json({ jobStates: { 'job-1': 0 } }),
			],
			[(): Response => eventStream()],
		);

		expect(await new ArmadaClient(config, 1).findJob('sb-one', 'marimohub')).toMatchObject({
			found: 'live',
			job: { jobId: 'job-1' },
		});
		expect(calls.map((call: Call): boolean => call.url === statusUrl)).toEqual([true, false, true]);
	});

	it('settles on no job when neither place has one after a few looks', async () => {
		stubSearch([], []);

		expect(await new ArmadaClient(config, 1).findJob('sb-none', 'marimohub')).toEqual({
			found: 'nothing',
		});
		expect(calls).toHaveLength(6);
	});

	it('rejects rather than answer when Armada cannot be asked', async () => {
		stubFetch(() => new Response('upstream connect error', { status: 503 }));

		expect(await rejection(new ArmadaClient(config, 1).findJob('sb-one', 'marimohub'))).toContain(
			'failed (503)',
		);
		expect(calls).toHaveLength(1);
	});

	it('rejects when the event stream reports an error', async () => {
		stubSearch(
			[(): Response => Response.json({})],
			[(): Response => eventStream({ error: { message: 'redis unavailable' } })],
		);

		expect(await rejection(new ArmadaClient(config, 1).findJob('sb-one', 'marimohub'))).toContain(
			'redis unavailable',
		);
	});
});

describe('isFinished', () => {
	const job: SubmittedJob = { jobId: 'job-1', jobSetId: 'sb-one', queue: 'team-a' };

	it("asks for the job set's states by the external uri, in the job's queue", async () => {
		stubFetch(Response.json({ jobStates: { 'job-1': 9 } }));

		expect(await new ArmadaClient(config).isFinished(job)).toBe(true);
		expect(calls[0]?.url).toBe('http://armada.example.com/v1/job/statusUsingExternalJobUri');
		expect(calls[0]?.body).toEqual({
			queue: 'team-a',
			jobset: 'sb-one',
			externalJobUri: 'sb-one',
		});
	});

	it('is true for every finished state: SUCCEEDED, FAILED, PREEMPTED, CANCELLED, REJECTED', async () => {
		const client: ArmadaClient = new ArmadaClient(config);
		for (const state of [3, 4, 8, 9, 10]) {
			stubFetch(Response.json({ jobStates: { 'job-1': state } }));
			// oxlint-disable-next-line no-await-in-loop -- one stubbed answer per state
			expect(await client.isFinished(job)).toBe(true);
		}
	});

	it('is false for every other state, and for a job the server does not list yet', async () => {
		const client: ArmadaClient = new ArmadaClient(config);
		for (const state of [0, 1, 2, 5, 6, 7]) {
			stubFetch(Response.json({ jobStates: { 'job-1': state } }));
			// oxlint-disable-next-line no-await-in-loop -- one stubbed answer per state
			expect(await client.isFinished(job)).toBe(false);
		}
		// A fresh submit can be missing from the database the server reads.
		stubFetch(Response.json({}));
		expect(await client.isFinished(job)).toBe(false);
		// Another job of the set finishing says nothing about this one.
		stubFetch(Response.json({ jobStates: { 'job-0': 9 } }));
		expect(await client.isFinished(job)).toBe(false);
	});

	it('gives up on a server that does not answer, instead of holding up startup', async () => {
		stubStalledFetch();

		const outcome: Promise<string> = rejection(new ArmadaClient(config).isFinished(job, 50));
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut: string | undefined = await Promise.race([
			outcome,
			new Promise<undefined>((resolve: (value: undefined) => void) => {
				timer = setTimeout(() => {
					resolve(undefined);
				}, 2000);
			}),
		]);
		clearTimeout(timer);
		expect(timedOut).toContain('TimeoutError');
	});
});

describe('submit to a mapped queue', () => {
	it('sends the queue it was given, not the default', async () => {
		stubFetch(Response.json({ jobResponseItems: [{ jobId: 'job-1' }] }));

		const job: SubmittedJob = await new ArmadaClient(config).submit(
			'sandbox-7',
			buildPodSpec(config, agent),
			'team-b',
		);

		expect(job.queue).toBe('team-b');
		expect(calls[0]?.body).toMatchObject({ queue: 'team-b', jobSetId: 'sandbox-7' });
	});
});
