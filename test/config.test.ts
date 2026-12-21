import { describe, expect, it } from 'bun:test';

import { DEFAULT_IMAGE, readConfig } from '../src/config.js';
import type { ArmadaConfig } from '../src/config.js';

const baseEnv: Record<string, string> = {
	ARMADA_URL: 'http://armada.example.com',
	ARMADA_QUEUE: 'marimohub',
	MARIMOHUB_COMPUTE_IMAGE: 'ghcr.io/example/marimo-sandbox:latest',
	ARMADA_AGENT_IMAGE: 'ghcr.io/example/kernel-agent:1',
	ARMADA_AGENT_TOKEN_SECRET: 'test-secret-of-at-least-32-characters',
};

describe('MARIMOHUB_COMPUTE_IMAGE', () => {
	it("is marimo's published sandbox image when unset", () => {
		const env: Record<string, string> = { ...baseEnv };
		delete env.MARIMOHUB_COMPUTE_IMAGE;
		expect(readConfig(env).image).toBe(DEFAULT_IMAGE);
	});

	it('takes the first of a list', () => {
		expect(readConfig({ ...baseEnv, MARIMOHUB_COMPUTE_IMAGE: 'a:1, b:2' }).image).toBe('a:1');
	});

	it('refuses an empty value rather than silently defaulting', () => {
		expect(() => readConfig({ ...baseEnv, MARIMOHUB_COMPUTE_IMAGE: '' })).toThrow(
			'at least one image',
		);
	});
});

describe('ARMADA_EXPOSE', () => {
	it('is a NodePort service unless told otherwise', () => {
		expect(readConfig(baseEnv).expose).toEqual({ kind: 'nodeport' });
	});

	it('is an Ingress with TLS on by default', () => {
		const config: ArmadaConfig = readConfig({ ...baseEnv, ARMADA_EXPOSE: 'ingress' });
		expect(config.expose).toEqual({
			kind: 'ingress',
			tls: true,
			certName: undefined,
			annotations: {},
		});
	});

	it('reads the certificate name and per-job annotations', () => {
		const config: ArmadaConfig = readConfig({
			...baseEnv,
			ARMADA_EXPOSE: 'ingress',
			ARMADA_INGRESS_TLS: 'false',
			ARMADA_INGRESS_CERT_NAME: 'kernels-',
			ARMADA_INGRESS_ANNOTATIONS: '{"nginx.ingress.kubernetes.io/proxy-read-timeout":"3600"}',
		});
		expect(config.expose).toEqual({
			kind: 'ingress',
			tls: false,
			certName: 'kernels-',
			annotations: { 'nginx.ingress.kubernetes.io/proxy-read-timeout': '3600' },
		});
	});

	it('rejects a value that is neither', () => {
		expect(() => readConfig({ ...baseEnv, ARMADA_EXPOSE: 'loadbalancer' })).toThrow(
			'ARMADA_EXPOSE must be nodeport or ingress, got: loadbalancer',
		);
	});

	it('rejects ingress settings beside a NodePort, rather than ignoring them', () => {
		expect(() =>
			readConfig({ ...baseEnv, ARMADA_INGRESS_TLS: 'true', ARMADA_INGRESS_CERT_NAME: 'x-' }),
		).toThrow('ARMADA_INGRESS_TLS, ARMADA_INGRESS_CERT_NAME only apply with ARMADA_EXPOSE=ingress');
	});

	it('rejects a TLS flag that is not true or false', () => {
		expect(() =>
			readConfig({ ...baseEnv, ARMADA_EXPOSE: 'ingress', ARMADA_INGRESS_TLS: 'yes' }),
		).toThrow('ARMADA_INGRESS_TLS must be true or false, got: yes');
	});

	it('rejects annotations that are not a JSON object of strings', () => {
		const ingress: Record<string, string> = { ...baseEnv, ARMADA_EXPOSE: 'ingress' };
		expect(() => readConfig({ ...ingress, ARMADA_INGRESS_ANNOTATIONS: 'nginx' })).toThrow(
			'ARMADA_INGRESS_ANNOTATIONS must be a JSON object, and is not valid JSON',
		);
		expect(() => readConfig({ ...ingress, ARMADA_INGRESS_ANNOTATIONS: '["a"]' })).toThrow(
			'ARMADA_INGRESS_ANNOTATIONS must be a JSON object, like',
		);
		expect(() => readConfig({ ...ingress, ARMADA_INGRESS_ANNOTATIONS: '{"a":1}' })).toThrow(
			'ARMADA_INGRESS_ANNOTATIONS: a must be a non-empty string',
		);
	});
});

describe('surface ports', () => {
	it('are empty unless marimohub enables a secondary surface', () => {
		expect(readConfig(baseEnv).surfacePorts).toEqual([]);
		expect(readConfig({ ...baseEnv, MARIMOHUB_SURFACES: 'marimo' }).surfacePorts).toEqual([]);
		// An id marimohub accepts but this table does not know can only come from
		// a newer marimohub, whose surface would have no port on the pod.
		expect(() => readConfig({ ...baseEnv, MARIMOHUB_SURFACES: 'vscode,jupyter' })).toThrow(
			'MARIMOHUB_SURFACES names "jupyter", a surface this adapter does not know',
		);
	});

	it("follow marimohub's surface variables and their defaults", () => {
		expect(readConfig({ ...baseEnv, MARIMOHUB_SURFACES: 'vscode' }).surfacePorts).toEqual([8443]);
		expect(
			readConfig({ ...baseEnv, MARIMOHUB_SURFACES: 'marimo, vscode,opencode' }).surfacePorts,
		).toEqual([8443, 4096]);
		expect(
			readConfig({
				...baseEnv,
				MARIMOHUB_SURFACES: 'opencode',
				MARIMOHUB_SURFACE_OPENCODE_PORT: '5000',
			}).surfacePorts,
		).toEqual([5000]);
	});

	it('reject a surface on the agent port or the kernel port', () => {
		expect(() =>
			readConfig({
				...baseEnv,
				MARIMOHUB_SURFACES: 'vscode',
				MARIMOHUB_SURFACE_VSCODE_PORT: '8718',
			}),
		).toThrow('is 8718, which is the agent port');
		expect(() =>
			readConfig({
				...baseEnv,
				MARIMOHUB_SURFACES: 'vscode',
				MARIMOHUB_SURFACE_VSCODE_PORT: '2718',
			}),
		).toThrow('is 2718, which is the kernel port');
	});

	it('reject a surface port that is not a port', () => {
		expect(() =>
			readConfig({ ...baseEnv, MARIMOHUB_SURFACES: 'vscode', MARIMOHUB_SURFACE_VSCODE_PORT: 'x' }),
		).toThrow('MARIMOHUB_SURFACE_VSCODE_PORT must be a port number');
	});
});

describe('ARMADA_IMAGE_PULL_SECRETS', () => {
	it('is empty when unset, so images are pulled anonymously', () => {
		expect(readConfig(baseEnv).imagePullSecrets).toEqual([]);
	});

	it('splits on commas, trims each name and drops empty entries', () => {
		expect(
			readConfig({ ...baseEnv, ARMADA_IMAGE_PULL_SECRETS: ' ghcr-pull , , quay-pull' })
				.imagePullSecrets,
		).toEqual(['ghcr-pull', 'quay-pull']);
	});

	it('refuses a value that names nothing rather than silently pulling anonymously', () => {
		expect(() => readConfig({ ...baseEnv, ARMADA_IMAGE_PULL_SECRETS: '' })).toThrow(
			'ARMADA_IMAGE_PULL_SECRETS must name at least one secret',
		);
		expect(() => readConfig({ ...baseEnv, ARMADA_IMAGE_PULL_SECRETS: ' , ' })).toThrow(
			'ARMADA_IMAGE_PULL_SECRETS must name at least one secret',
		);
	});
});

describe('ARMADA_POD_LABELS and ARMADA_POD_ANNOTATIONS', () => {
	it('are empty when unset', () => {
		const config: ArmadaConfig = readConfig(baseEnv);
		expect(config.podLabels).toEqual({});
		expect(config.podAnnotations).toEqual({});
	});

	it('read a JSON object of tags, prefixed keys included', () => {
		const config: ArmadaConfig = readConfig({
			...baseEnv,
			ARMADA_POD_LABELS: '{"team": "quant", "example.com/cost-center": "cc-1234"}',
			ARMADA_POD_ANNOTATIONS: '{"example.com/owner": "Quant Research <quant@example.com>"}',
		});
		expect(config.podLabels).toEqual({ team: 'quant', 'example.com/cost-center': 'cc-1234' });
		expect(config.podAnnotations).toEqual({
			'example.com/owner': 'Quant Research <quant@example.com>',
		});
	});

	it('reject a key Kubernetes would refuse, rather than failing every pod later', () => {
		for (const key of ['', 'has space', '-team', 'Example.com/team', 'a'.repeat(64), 'a/']) {
			const tags: string = JSON.stringify({ [key]: 'x' });
			expect(() => readConfig({ ...baseEnv, ARMADA_POD_LABELS: tags })).toThrow(
				'ARMADA_POD_LABELS',
			);
			expect(() => readConfig({ ...baseEnv, ARMADA_POD_ANNOTATIONS: tags })).toThrow(
				'ARMADA_POD_ANNOTATIONS',
			);
		}
	});

	it('reject a label value Kubernetes would refuse, but not the same annotation value', () => {
		for (const value of ['quant@example.com', 'two words', 'a'.repeat(64), '-quant']) {
			const tags: string = JSON.stringify({ owner: value });
			expect(() => readConfig({ ...baseEnv, ARMADA_POD_LABELS: tags })).toThrow(
				'not a valid label value',
			);
			expect(readConfig({ ...baseEnv, ARMADA_POD_ANNOTATIONS: tags }).podAnnotations).toEqual({
				owner: value,
			});
		}
	});

	it("reject Armada's keys, the sandbox mark and the compute profile annotation", () => {
		for (const key of [
			'armada_queue_id',
			'armadaproject.io/failFast',
			'marimohub/sandbox',
			'hub.marimo.io/compute-profile',
		]) {
			const tags: string = JSON.stringify({ [key]: 'x' });
			expect(() => readConfig({ ...baseEnv, ARMADA_POD_LABELS: tags })).toThrow('reserved');
			expect(() => readConfig({ ...baseEnv, ARMADA_POD_ANNOTATIONS: tags })).toThrow('reserved');
		}
	});

	it('accept an empty label value and an empty or blank annotation value, as Kubernetes does', () => {
		const config: ArmadaConfig = readConfig({
			...baseEnv,
			ARMADA_POD_LABELS: '{"example.com/gpu-pool": ""}',
			ARMADA_POD_ANNOTATIONS: '{"example.com/empty": "", "example.com/blank": " "}',
		});
		expect(config.podLabels).toEqual({ 'example.com/gpu-pool': '' });
		expect(config.podAnnotations).toEqual({ 'example.com/empty': '', 'example.com/blank': ' ' });
		expect(() => readConfig({ ...baseEnv, ARMADA_POD_LABELS: '{"team": " "}' })).toThrow(
			'not a valid label value',
		);
	});

	it('reject anything but a JSON object of strings', () => {
		for (const value of ['nope', '[]', '{"team": 1}', '{"team": null}']) {
			expect(() => readConfig({ ...baseEnv, ARMADA_POD_LABELS: value })).toThrow(
				'ARMADA_POD_LABELS',
			);
			expect(() => readConfig({ ...baseEnv, ARMADA_POD_ANNOTATIONS: value })).toThrow(
				'ARMADA_POD_ANNOTATIONS',
			);
		}
	});
});

describe('security context ids', () => {
	it('are all unset unless the environment says otherwise', () => {
		const config: ArmadaConfig = readConfig(baseEnv);
		expect(config.runAsUser).toBeUndefined();
		expect(config.runAsGroup).toBeUndefined();
		expect(config.fsGroup).toBeUndefined();
	});

	it('read each id independently, zero included', () => {
		const config: ArmadaConfig = readConfig({
			...baseEnv,
			ARMADA_RUN_AS_USER: '1000',
			ARMADA_RUN_AS_GROUP: '0',
			ARMADA_FS_GROUP: '2000',
		});
		expect(config.runAsUser).toBe(1000);
		expect(config.runAsGroup).toBe(0);
		expect(config.fsGroup).toBe(2000);

		expect(readConfig({ ...baseEnv, ARMADA_FS_GROUP: '2000' })).toMatchObject({
			runAsUser: undefined,
			runAsGroup: undefined,
			fsGroup: 2000,
		});
	});

	it('reject anything that is not a whole number', () => {
		expect(() => readConfig({ ...baseEnv, ARMADA_RUN_AS_USER: 'nobody' })).toThrow(
			'ARMADA_RUN_AS_USER must be a whole number, got: nobody',
		);
		expect(() => readConfig({ ...baseEnv, ARMADA_RUN_AS_GROUP: '-1' })).toThrow(
			'ARMADA_RUN_AS_GROUP must be a whole number, got: -1',
		);
		expect(() => readConfig({ ...baseEnv, ARMADA_FS_GROUP: '1.5' })).toThrow(
			'ARMADA_FS_GROUP must be a whole number, got: 1.5',
		);
		expect(() => readConfig({ ...baseEnv, ARMADA_FS_GROUP: '' })).toThrow(
			'ARMADA_FS_GROUP must be a whole number, got: ',
		);
	});
});

describe('ARMADA_START_TIMEOUT_SECONDS', () => {
	it('defaults to five minutes', () => {
		expect(readConfig(baseEnv).startTimeoutSeconds).toBe(300);
	});

	it('reads a whole number of seconds', () => {
		expect(
			readConfig({ ...baseEnv, ARMADA_START_TIMEOUT_SECONDS: '600' }).startTimeoutSeconds,
		).toBe(600);
	});

	it('rejects zero and anything that is not a whole number', () => {
		expect(() => readConfig({ ...baseEnv, ARMADA_START_TIMEOUT_SECONDS: '0' })).toThrow(
			'ARMADA_START_TIMEOUT_SECONDS must be a whole number of seconds, got: 0',
		);
		expect(() => readConfig({ ...baseEnv, ARMADA_START_TIMEOUT_SECONDS: '5m' })).toThrow(
			'ARMADA_START_TIMEOUT_SECONDS must be a whole number of seconds, got: 5m',
		);
	});
});

describe('ARMADA_AGENT_TOKEN_SECRET', () => {
	it('is required, since every sandbox token derives from it', () => {
		const env: Record<string, string> = { ...baseEnv };
		delete env.ARMADA_AGENT_TOKEN_SECRET;
		expect(() => readConfig(env)).toThrow('Missing required env var: ARMADA_AGENT_TOKEN_SECRET');
	});

	it('refuses a secret too short to be one', () => {
		expect(() => readConfig({ ...baseEnv, ARMADA_AGENT_TOKEN_SECRET: 'changeme' })).toThrow(
			'at least 32 characters',
		);
		expect(readConfig(baseEnv).agentTokenSecret).toBe('test-secret-of-at-least-32-characters');
	});
});

describe('ARMADA_GPU_NODE_SELECTORS', () => {
	const a100: string = '{"A100": {"nvidia.com/gpu.product": "NVIDIA-A100-SXM4-80GB"}}';

	it('is empty when unset, which leaves GPU profiles off', () => {
		expect(readConfig(baseEnv).gpuNodeSelectors).toEqual({});
	});

	it('upper-cases each type, as marimohub does with the type a profile names', () => {
		const config: ArmadaConfig = readConfig({
			...baseEnv,
			ARMADA_GPU_NODE_SELECTORS:
				'{"h100": {"nvidia.com/gpu.product": "NVIDIA-H100-80GB-HBM3", "pool": "gpu"}}',
		});
		expect(config.gpuNodeSelectors).toEqual({
			H100: { 'nvidia.com/gpu.product': 'NVIDIA-H100-80GB-HBM3', pool: 'gpu' },
		});
	});

	it('rejects anything but an object of non-empty label maps', () => {
		for (const value of [
			'nope',
			'[]',
			'{"A100": "NVIDIA-A100"}',
			'{"A100": {}}',
			'{"A100": {"k": ""}}',
		]) {
			expect(() => readConfig({ ...baseEnv, ARMADA_GPU_NODE_SELECTORS: value })).toThrow(
				'ARMADA_GPU_NODE_SELECTORS',
			);
		}
	});

	it('refuses a map that names nothing rather than silently turning GPUs off', () => {
		expect(() => readConfig({ ...baseEnv, ARMADA_GPU_NODE_SELECTORS: '{}' })).toThrow(
			'must map at least one GPU type',
		);
	});

	it('refuses at startup a profile whose GPU type it does not map', () => {
		expect(() =>
			readConfig({
				...baseEnv,
				ARMADA_GPU_NODE_SELECTORS: a100,
				MARIMOHUB_COMPUTE_PROFILES: 'small:cpu=1;mem=2Gi,gpu:cpu=8;mem=32Gi;gpu=h100:2',
			}),
		).toThrow('names GPU type H100, which ARMADA_GPU_NODE_SELECTORS does not map; it maps A100');
	});

	it('refuses at startup an app profile whose GPU type it does not map', () => {
		expect(() =>
			readConfig({
				...baseEnv,
				ARMADA_GPU_NODE_SELECTORS: a100,
				MARIMOHUB_COMPUTE_PROFILES: 'small:cpu=1;mem=2Gi,gpu:cpu=8;mem=32Gi;gpu=A100',
				MARIMOHUB_COMPUTE_APP_PROFILES: 'app:cpu=1;mem=2Gi,app-gpu:cpu=8;gpu=t4',
			}),
		).toThrow(
			'MARIMOHUB_COMPUTE_APP_PROFILES names GPU type T4, which ARMADA_GPU_NODE_SELECTORS does not map; it maps A100',
		);
	});

	it('accepts profiles whose GPU types are all mapped, in any case', () => {
		expect(() =>
			readConfig({
				...baseEnv,
				ARMADA_GPU_NODE_SELECTORS: a100,
				MARIMOHUB_COMPUTE_PROFILES: 'small:cpu=1,gpu:gpu=a100;cpu=8, big:gpu=A100:4',
				MARIMOHUB_COMPUTE_APP_PROFILES: 'app:cpu=1,app-gpu:gpu=a100:2',
			}),
		).not.toThrow();
	});

	it('leaves GPU profiles to marimohub when unset, which strips them and says so', () => {
		expect(() =>
			readConfig({ ...baseEnv, MARIMOHUB_COMPUTE_PROFILES: 'gpu:cpu=8;gpu=H100' }),
		).not.toThrow();
	});
});

describe('ARMADA_KERNEL_MAX_LIFETIME_SECONDS', () => {
	it('is twice the session lifetime marimohub hands over, so an extended session lives on', () => {
		expect(readConfig(baseEnv, { sessionMaxLifetimeSeconds: 14_400 }).maxLifetimeSeconds).toBe(
			28_800,
		);
	});

	it('is a day without marimohub, as in the smoke test', () => {
		expect(readConfig(baseEnv).maxLifetimeSeconds).toBe(86_400);
	});

	it('replaces the default when set', () => {
		const env: Record<string, string> = {
			...baseEnv,
			ARMADA_KERNEL_MAX_LIFETIME_SECONDS: '43200',
		};
		expect(readConfig(env, { sessionMaxLifetimeSeconds: 14_400 }).maxLifetimeSeconds).toBe(43_200);
		expect(readConfig(env).maxLifetimeSeconds).toBe(43_200);
	});

	it('may equal the session lifetime', () => {
		const env: Record<string, string> = { ...baseEnv, ARMADA_KERNEL_MAX_LIFETIME_SECONDS: '14400' };
		expect(readConfig(env, { sessionMaxLifetimeSeconds: 14_400 }).maxLifetimeSeconds).toBe(14_400);
	});

	it('refuses a cap below the session lifetime, which would kill sessions before they are saved', () => {
		const env: Record<string, string> = { ...baseEnv, ARMADA_KERNEL_MAX_LIFETIME_SECONDS: '3600' };
		expect(() => readConfig(env, { sessionMaxLifetimeSeconds: 14_400 })).toThrow(
			'ARMADA_KERNEL_MAX_LIFETIME_SECONDS (3600) must be at least',
		);
	});

	it('refuses a value that is not whole seconds', () => {
		expect(() =>
			readConfig(
				{ ...baseEnv, ARMADA_KERNEL_MAX_LIFETIME_SECONDS: '1.5h' },
				{
					sessionMaxLifetimeSeconds: 60,
				},
			),
		).toThrow('ARMADA_KERNEL_MAX_LIFETIME_SECONDS must be a whole number of seconds');
	});
});

describe('the seconds settings', () => {
	const names: string[] = [
		'ARMADA_COMMAND_MAX_SECONDS',
		'ARMADA_START_TIMEOUT_SECONDS',
		'ARMADA_KERNEL_MAX_LIFETIME_SECONDS',
	];
	for (const name of names) {
		it(`refuses ${name} set but empty, rather than reading it as 0`, () => {
			for (const blank of ['', '  ']) {
				expect(() => readConfig({ ...baseEnv, [name]: blank })).toThrow(
					`${name} must be a whole number of seconds`,
				);
			}
		});
	}

	it('still takes 0 for ARMADA_COMMAND_MAX_SECONDS, which turns the backstop off', () => {
		expect(readConfig({ ...baseEnv, ARMADA_COMMAND_MAX_SECONDS: '0' }).commandMaxSeconds).toBe(0);
	});
});

describe('JSON settings', () => {
	const names: string[] = [
		'ARMADA_POD_ANNOTATIONS',
		'ARMADA_POD_LABELS',
		'ARMADA_INGRESS_ANNOTATIONS',
		'ARMADA_QUEUE_BY_USER',
		'ARMADA_QUEUE_BY_PROJECT',
		'ARMADA_GPU_NODE_SELECTORS',
	];
	for (const name of names) {
		it(`never repeats ${name} in the error, since a credential may be pasted into it`, () => {
			const env: Record<string, string> = {
				...baseEnv,
				...(name === 'ARMADA_INGRESS_ANNOTATIONS' ? { ARMADA_EXPOSE: 'ingress' } : {}),
			};
			for (const raw of ['{"x":"hunter2"', '["hunter2"]', '"hunter2"']) {
				let message: string = '';
				try {
					readConfig({ ...env, [name]: raw });
				} catch (error: unknown) {
					message = String(error);
				}
				expect(message).toContain(`${name} must be a JSON object`);
				expect(message).not.toContain('hunter2');
			}
		});
	}
});

describe('ARMADA_NAMESPACE and ARMADA_PRIORITY_CLASS', () => {
	it('refuse an empty value, which would be submitted as is', () => {
		for (const name of ['ARMADA_NAMESPACE', 'ARMADA_PRIORITY_CLASS']) {
			for (const blank of ['', ' ']) {
				expect(() => readConfig({ ...baseEnv, [name]: blank })).toThrow(`${name} is empty`);
			}
		}
	});

	it('keep their defaults when unset', () => {
		const config: ArmadaConfig = readConfig(baseEnv);
		expect(config.namespace).toBe('default');
		expect(config.priorityClassName).toBeUndefined();
	});
});
