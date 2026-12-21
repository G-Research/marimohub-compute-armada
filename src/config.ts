import { readFileSync } from 'node:fs';

import { COMPUTE_PROFILE_ANNOTATION, SANDBOX_MARK } from './armada.js';
import type { ArmadaAuth } from './auth.js';
import { RESERVED_NAMES } from './podspec.js';
import { loadPodTemplateFile } from './podtemplate.js';
import type { PodTemplate } from './podtemplate.js';
import type { AdapterFactoryContext } from './types.js';

/**
 * How the kernel port and the agent port are reached from outside the pod.
 *
 * `nodeport` asks Armada for a NodePort service: the address event carries
 * `hostIP:nodePort` per port, plaintext HTTP on the cluster's own network. It is
 * what a local kind cluster can offer with nothing installed.
 *
 * `ingress` asks for an Ingress: one hostname per port, named by the executor
 * (its `podDefaults.ingress.hostnameSuffix`), served by whatever ingress
 * controller the worker cluster runs. The Ingress Armada generates carries no
 * `ingressClassName`, so the cluster needs a default class or an annotation
 * that names one. With `tls` the URLs are `https` and the Ingress names a
 * certificate secret: `certName`, or Armada's `<namespace>-` default, either
 * one with the executor's `certNameSuffix` appended. `annotations` land on
 * every job's Ingress on top of the executor's cluster-wide ones, which is
 * where a websocket read timeout or an IP allowlist goes.
 */
export type Exposure =
	| { kind: 'nodeport' }
	| {
			kind: 'ingress';
			tls: boolean;
			certName?: string | undefined;
			annotations: Record<string, string>;
	  };

export interface ArmadaConfig {
	/** Armada REST gateway base URL, http or https. */
	url: string;
	/** NodePort service or Ingress, for both ports at once. */
	expose: Exposure;
	/** Armada queue jobs are submitted to when no owner map claims them. */
	queue: string;
	/**
	 * User id to queue, and project id to queue: the fairness model of a
	 * multi-tenant deployment (`queues.ts`). A user's entry wins over their
	 * project's. Empty means every sandbox goes to `queue`.
	 */
	queueByUser: Record<string, string>;
	queueByProject: Record<string, string>;
	/** Kubernetes namespace the executor creates pods in. */
	namespace: string;
	/**
	 * Armada priority class, not a Kubernetes one. Must be in the server's
	 * `allowedPriorityClassNames`. Leave unset to get the server default, which
	 * ships as `armada-default` (`preemptible: false`); only override with
	 * something at least as protected, or sessions die mid-use.
	 */
	priorityClassName?: string | undefined;
	/** Kernel container image. */
	image: string;
	/** Public hostname kernels are reached at. */
	sandboxHostname?: string | undefined;
	/** Port marimo serves on inside the pod. */
	port: number;
	/**
	 * Image of the kernel agent, which an init container copies into the kernel
	 * container (docs/ARCHITECTURE.md). Required: there is no public default yet, and
	 * a wrong guess would fail at the first session rather than at startup.
	 */
	agentImage: string;
	/** Port the agent listens on inside the pod, exposed next to the kernel's. */
	agentPort: number;
	/**
	 * Key each sandbox's agent token is derived from, with the sandbox id
	 * (`agentToken` in `sandbox.ts`). marimohub reaches a sandbox through a new
	 * instance on every path after the first, in another process after a restart
	 * too, so the token cannot be a random value one instance keeps. Every
	 * marimohub process running the adapter must share it; changing it cuts every
	 * running sandbox off from its agent.
	 */
	agentTokenSecret: string;
	/**
	 * Names of secrets in `namespace` the pod pulls its images with. Both the
	 * kernel image and the agent image are pulled by the worker cluster, never by
	 * marimohub, so a private registry needs a credential that cluster holds and
	 * the pod names. Empty means anonymous pulls.
	 */
	imagePullSecrets: string[];
	/**
	 * Pod-level `securityContext` ids, each unset unless the environment says so.
	 * A cluster may run an admission policy that rejects a pod which does not say
	 * who it runs as. Pod-level rather than container-level so the init container
	 * that copies the agent runs with the same ids as the kernel container.
	 *
	 * `fsGroup` matters as much as `runAsUser`: the agent's volume is an
	 * `emptyDir`, mounted root-owned, so a non-root user can only have the agent
	 * written into it when the volume is group-owned by a group the pod runs with.
	 */
	runAsUser?: number | undefined;
	runAsGroup?: number | undefined;
	fsGroup?: number | undefined;
	/**
	 * Ports of marimohub's enabled secondary surfaces (VS Code, OpenCode),
	 * declared on every pod and exposed like the kernel's, so `exposePort` can
	 * answer for them. Read from marimohub's own `MARIMOHUB_SURFACES` and
	 * `MARIMOHUB_SURFACE_<ID>_PORT` variables rather than a variable of ours, so
	 * the `multiPort` capability is advertised exactly when the surfaces marimohub
	 * will ask for are on every sandbox. Empty when no surface is enabled.
	 */
	surfacePorts: number[];
	/**
	 * GPU type, as a compute profile names it, to the `nodeSelector` that puts a
	 * pod on a node with that GPU. Keys are upper-cased, as marimohub upper-cases
	 * the type. Empty means GPU profiles are not offered: without a mapping the
	 * type could only be dropped, and an `A100` profile landing on whatever GPU
	 * is free is worse than marimohub saying at startup that GPUs are ignored.
	 */
	gpuNodeSelectors: Record<string, Record<string, string>>;
	/**
	 * Fixed labels and annotations for every kernel pod, for whatever the cluster
	 * reads them with: cost allocation, admission policies, `kubectl -l`. Armada
	 * copies a job's labels and annotations onto its pod, and Lookout shows the
	 * annotations. Empty unless the environment sets them.
	 */
	podLabels: Record<string, string>;
	podAnnotations: Record<string, string>;
	/**
	 * What `ARMADA_POD_TEMPLATE_FILE` adds to every kernel pod: volumes, the
	 * kernel container's environment and mounts, and its service account
	 * settings (`podtemplate.ts`). Unset, the pod is exactly what it was before
	 * the setting existed.
	 */
	podTemplate?: PodTemplate | undefined;
	/**
	 * Hard cap on one pod, submitted as `activeDeadlineSeconds`: an orphan
	 * backstop behind marimohub's own session lifetime, never the lifetime itself
	 * (`readLifetime`). Armada gives any pod without one the server default, 72
	 * hours as shipped, so a kernel must always carry its own.
	 */
	maxLifetimeSeconds: number;
	/**
	 * Backstop for a single `exec`, in seconds. `0` turns it off.
	 *
	 * Not a timeout: the caller's own `ExecOptions.timeout` is the timeout, and
	 * most of marimohub's exec calls deliberately carry none because unpacking a
	 * workspace or running a data preview legitimately takes minutes. This is the
	 * hours-later answer to "nobody expected this to still be running", which
	 * otherwise holds a request and a process for the rest of the session. It is
	 * enforced by the agent, as the deadline of a command that arrived without
	 * one. Streams are exempt: how long one stays open is the consumer's choice.
	 */
	commandMaxSeconds: number;
	/**
	 * How long a sandbox start waits for its job to run, in seconds: the time it
	 * spends in the queue, being scheduled, pulling images and running the agent's
	 * init container, together.
	 *
	 * marimohub's `MARIMOHUB_SANDBOX_STARTUP_TIMEOUT_SECONDS` does not cover any of
	 * this. Its clock starts once the sandbox is reachable, so this is the only
	 * bound on the queue wait. marimohub marks a session that is still starting
	 * after 15 minutes as failed, which caps what a larger value can buy.
	 */
	startTimeoutSeconds: number;
	/** How to authenticate to Armada. */
	auth: ArmadaAuth;
	/**
	 * Lookout base URL, for `listActive`. Armada's own API has no "list the jobs
	 * I own" call, and Lookout is the component that aggregates jobs across every
	 * executor cluster, so enumeration goes through it. Optional: without it the
	 * provider does not advertise `listActive` and marimohub skips reconciliation,
	 * which is exactly the behaviour before this existed.
	 */
	lookoutUrl?: string | undefined;
}

/** Shortest `ARMADA_AGENT_TOKEN_SECRET` accepted; `openssl rand -hex 32`, as the error suggests, prints 64. */
const MIN_TOKEN_SECRET_LENGTH = 32;

function readTokenSecret(env: Record<string, string | undefined>): string {
	const secret: string = required(env, 'ARMADA_AGENT_TOKEN_SECRET');
	if (secret.length < MIN_TOKEN_SECRET_LENGTH) {
		throw new Error(
			`ARMADA_AGENT_TOKEN_SECRET must be at least ${String(MIN_TOKEN_SECRET_LENGTH)} characters; generate one with \`openssl rand -hex 32\``,
		);
	}
	return secret;
}

function required(env: Record<string, string | undefined>, name: string): string {
	const value: string | undefined = env[name];
	if (!value) throw new Error(`Missing required env var: ${name}`);
	return value;
}

/**
 * A name that may be left unset, but not set empty: an empty namespace or
 * priority class would be submitted as is, and fail every session.
 */
function optionalName(env: Record<string, string | undefined>, name: string): string | undefined {
	const value: string | undefined = env[name];
	if (value !== undefined && !value.trim()) throw new Error(`${name} is empty`);
	return value;
}

/** As `required`, but rejects anything that is not an http(s) URL. */
function requiredUrl(env: Record<string, string | undefined>, name: string): string {
	const value: string = required(env, name);
	const parsed: URL | null = URL.canParse(value) ? new URL(value) : null;
	if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
		throw new Error(`${name} must be an http(s) URL, got: ${value}`);
	}
	return value;
}

/** As `requiredUrl`, but absent is a valid answer. */
function optionalUrl(env: Record<string, string | undefined>, name: string): string | undefined {
	if (env[name] === undefined) return undefined;
	return requiredUrl(env, name);
}

function optionalPort(
	env: Record<string, string | undefined>,
	name: string,
	fallback: number,
): number {
	const raw: string | undefined = env[name];
	if (raw === undefined) return fallback;
	const value: number = Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > 65535) {
		throw new Error(`${name} must be a port number between 1 and 65535, got: ${raw}`);
	}
	return value;
}

function optionalSeconds(
	env: Record<string, string | undefined>,
	name: string,
	fallback: number,
	least: number = 1,
): number {
	const raw: string | undefined = env[name];
	if (raw === undefined) return fallback;
	// Number('') is 0, which would silently turn ARMADA_COMMAND_MAX_SECONDS off.
	const value: number = raw.trim() === '' ? Number.NaN : Number(raw);
	if (!Number.isInteger(value) || value < least) {
		throw new Error(`${name} must be a whole number of seconds, got: ${raw}`);
	}
	return value;
}

/**
 * A uid or gid for the pod's `securityContext`. Absent means the field is
 * left out and the cluster decides; zero is root, a real answer, so the only
 * rejects are a non-integer or a negative. No default: a guessed uid is wrong
 * on every cluster that does not need one, and which uid a kernel image
 * tolerates is a property of that image.
 */
function optionalId(env: Record<string, string | undefined>, name: string): number | undefined {
	const raw: string | undefined = env[name];
	if (raw === undefined) return undefined;
	// Number('') is 0, which would make a blank value root.
	const value: number = raw.trim() === '' ? Number.NaN : Number(raw);
	if (!Number.isInteger(value) || value < 0) {
		throw new Error(`${name} must be a whole number, got: ${raw}`);
	}
	return value;
}

/**
 * Comma-separated secret names. Set but naming nothing is refused: an empty
 * list would silently pull anonymously and fail at the first session rather
 * than at startup.
 */
function readImagePullSecrets(env: Record<string, string | undefined>): string[] {
	const raw: string | undefined = env.ARMADA_IMAGE_PULL_SECRETS;
	if (raw === undefined) return [];
	const names: string[] = raw
		.split(',')
		.map((name: string) => name.trim())
		.filter((name: string) => name !== '');
	if (names.length === 0) {
		throw new Error('ARMADA_IMAGE_PULL_SECRETS must name at least one secret');
	}
	return names;
}

/**
 * At most one mechanism may be configured. Anonymous is a real choice, not a
 * fallback: the quickstart server runs with `anonymousAuth: true`.
 */
function readAuth(env: Record<string, string | undefined>): ArmadaAuth {
	const username: string | undefined = env.ARMADA_AUTH_USERNAME;
	const password: string | undefined = env.ARMADA_AUTH_PASSWORD;
	const token: string | undefined = env.ARMADA_AUTH_TOKEN;
	const tokenFile: string | undefined = env.ARMADA_AUTH_TOKEN_FILE;

	const configured: string[] = [
		username !== undefined || password !== undefined ? 'ARMADA_AUTH_USERNAME/PASSWORD' : undefined,
		token !== undefined ? 'ARMADA_AUTH_TOKEN' : undefined,
		tokenFile !== undefined ? 'ARMADA_AUTH_TOKEN_FILE' : undefined,
	].filter((name: string | undefined) => name !== undefined);

	if (configured.length > 1) {
		throw new Error(`Configure one Armada auth mechanism, found: ${configured.join(', ')}`);
	}

	if (username !== undefined || password !== undefined) {
		if (!username || !password) {
			throw new Error('ARMADA_AUTH_USERNAME and ARMADA_AUTH_PASSWORD must be set together');
		}
		return { kind: 'basic', username, password };
	}

	if (token !== undefined) {
		if (!token.trim()) throw new Error('ARMADA_AUTH_TOKEN is empty');
		return { kind: 'bearer', token: token.trim() };
	}

	if (tokenFile !== undefined) {
		// Read once here so a bad path fails marimohub's startup rather than the
		// first session. The value is re-read per request, not cached.
		let contents: string;
		try {
			contents = readFileSync(tokenFile, 'utf8');
		} catch {
			throw new Error(`ARMADA_AUTH_TOKEN_FILE cannot be read: ${tokenFile}`);
		}
		if (!contents.trim()) throw new Error(`ARMADA_AUTH_TOKEN_FILE is empty: ${tokenFile}`);
		return { kind: 'bearerFile', path: tokenFile };
	}

	return { kind: 'anonymous' };
}

/**
 * Ingress settings only mean something under `ARMADA_EXPOSE=ingress`; one set
 * beside a NodePort would be silently ignored, which is the kind of startup
 * mistake startup validation exists to catch.
 */
function readExposure(env: Record<string, string | undefined>): Exposure {
	const kind: string = env.ARMADA_EXPOSE ?? 'nodeport';
	const ingressVars: string[] = [
		'ARMADA_INGRESS_TLS',
		'ARMADA_INGRESS_CERT_NAME',
		'ARMADA_INGRESS_ANNOTATIONS',
	].filter((name: string) => env[name] !== undefined);

	if (kind === 'nodeport') {
		if (ingressVars.length > 0) {
			throw new Error(
				`${ingressVars.join(', ')} only apply with ARMADA_EXPOSE=ingress, and ARMADA_EXPOSE is nodeport`,
			);
		}
		return { kind: 'nodeport' };
	}
	if (kind !== 'ingress') {
		throw new Error(`ARMADA_EXPOSE must be nodeport or ingress, got: ${kind}`);
	}

	const tlsRaw: string = env.ARMADA_INGRESS_TLS ?? 'true';
	if (tlsRaw !== 'true' && tlsRaw !== 'false') {
		throw new Error(`ARMADA_INGRESS_TLS must be true or false, got: ${tlsRaw}`);
	}
	const certName: string | undefined = env.ARMADA_INGRESS_CERT_NAME;
	if (certName !== undefined && !certName.trim()) {
		throw new Error('ARMADA_INGRESS_CERT_NAME is empty');
	}
	return {
		kind: 'ingress',
		tls: tlsRaw === 'true',
		certName,
		annotations: readStringMap(env, 'ARMADA_INGRESS_ANNOTATIONS'),
	};
}

/**
 * A JSON object of non-empty strings: an Ingress annotation map, or an owner
 * to queue map. Absent is the empty map. `allowEmpty` keeps empty and blank
 * values, which Kubernetes accepts on pod labels and annotations.
 */
function readStringMap(
	env: Record<string, string | undefined>,
	name: string,
	allowEmpty: boolean = false,
): Record<string, string> {
	const raw: string | undefined = env[name];
	if (raw === undefined) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// Never the text itself: these maps are where a credential gets pasted.
		throw new Error(`${name} must be a JSON object, and is not valid JSON`);
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${name} must be a JSON object, like {"key": "value"}`);
	}
	const map: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
			throw new Error(`${name}: ${key} must be a ${allowEmpty ? '' : 'non-empty '}string`);
		}
		map[key] = value;
	}
	return map;
}

/**
 * marimohub's secondary surfaces and their port variables, transcribed from
 * `packages/config/src/surfaces.ts`. marimohub validates the same variables
 * itself (unknown ids, shared ports, the kernel's port), so this only has to
 * read them the same way; what it adds is the collision with the agent's port,
 * which marimohub cannot know about.
 */
const SURFACES: readonly { id: string; variable: string; defaultPort: number }[] = [
	{ id: 'vscode', variable: 'MARIMOHUB_SURFACE_VSCODE_PORT', defaultPort: 8443 },
	{ id: 'opencode', variable: 'MARIMOHUB_SURFACE_OPENCODE_PORT', defaultPort: 4096 },
];

/** marimohub's primary surface, which is the kernel itself and needs no port here. */
const PRIMARY_SURFACE = 'marimo';

function readSurfacePorts(env: Record<string, string | undefined>): number[] {
	const enabled: Set<string> = new Set(
		(env.MARIMOHUB_SURFACES ?? PRIMARY_SURFACE)
			.split(',')
			.map((id: string) => id.trim())
			.filter((id: string) => id !== ''),
	);
	// marimohub refuses an id it does not know, so one reaching here can only
	// come from a marimohub newer than this table, whose surface would then have
	// no port on the pod and fail at exposePort after launch instead of here.
	for (const id of enabled) {
		if (id !== PRIMARY_SURFACE && !SURFACES.some((surface: { id: string }) => surface.id === id)) {
			throw new Error(
				`MARIMOHUB_SURFACES names "${id}", a surface this adapter does not know; it knows ${SURFACES.map((surface: { id: string }) => surface.id).join(', ')}`,
			);
		}
	}
	const ports: number[] = [];
	for (const surface of SURFACES) {
		if (!enabled.has(surface.id)) continue;
		ports.push(optionalPort(env, surface.variable, surface.defaultPort));
	}
	return ports;
}

/**
 * `ARMADA_GPU_NODE_SELECTORS`: a JSON object of GPU type to a non-empty object
 * of node label to value. Set but naming nothing is refused, as an empty map
 * would silently turn GPU profiles off.
 */
function readGpuNodeSelectors(
	env: Record<string, string | undefined>,
): Record<string, Record<string, string>> {
	const name: string = 'ARMADA_GPU_NODE_SELECTORS';
	const raw: string | undefined = env[name];
	if (raw === undefined) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// Never the text itself: these maps are where a credential gets pasted.
		throw new Error(`${name} must be a JSON object, and is not valid JSON`);
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${name} must be a JSON object, like {"key": "value"}`);
	}
	const selectors: Record<string, Record<string, string>> = {};
	for (const [type, selector] of Object.entries(parsed)) {
		const invalid: Error = new Error(
			`${name}: ${type} must be an object of node label to value, like {"nvidia.com/gpu.product": "NVIDIA-A100-SXM4-80GB"}`,
		);
		if (typeof selector !== 'object' || selector === null || Array.isArray(selector)) {
			throw invalid;
		}
		const labels: Record<string, string> = {};
		for (const [label, value] of Object.entries(selector)) {
			if (!label.trim() || typeof value !== 'string' || !value.trim()) throw invalid;
			labels[label] = value;
		}
		if (Object.keys(labels).length === 0) throw invalid;
		selectors[type.toUpperCase()] = labels;
	}
	if (Object.keys(selectors).length === 0) {
		throw new Error(`${name} must map at least one GPU type`);
	}
	return selectors;
}

/** A label value, and the name half of a label or annotation key. */
const K8S_NAME: RegExp = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

/** The optional prefix of a key: a lowercase DNS subdomain. */
const K8S_PREFIX: RegExp = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** Kubernetes' qualified-name rule, which label and annotation keys both follow. */
function isQualifiedName(key: string): boolean {
	const slash: number = key.lastIndexOf('/');
	if (slash === -1) return K8S_NAME.test(key);
	const prefix: string = key.slice(0, slash);
	return prefix.length <= 253 && K8S_PREFIX.test(prefix) && K8S_NAME.test(key.slice(slash + 1));
}

/**
 * Keys an operator may not set. Armada stamps `armada_*` labels and annotations
 * on every pod over whatever the job carries, and `armadaproject.io/` is where
 * its scheduling switches live (`failFast`, gangs), which a tag must not flip.
 * `marimohub/sandbox` is what `listActive` recognises our jobs by, and the
 * compute profile annotation is marimohub's to fill.
 */
function isReservedKey(key: string): boolean {
	return (
		key.startsWith('armada_') ||
		key.startsWith('armadaproject.io/') ||
		key === SANDBOX_MARK ||
		key === COMPUTE_PROFILE_ANNOTATION
	);
}

/**
 * `ARMADA_POD_LABELS` or `ARMADA_POD_ANNOTATIONS`. Armada does not check either
 * at submit, so a key or label value Kubernetes refuses would be accepted, and
 * then fail every session when the executor creates the pod. Checked here, it
 * stops startup instead.
 */
function readPodMetadata(
	env: Record<string, string | undefined>,
	name: string,
	kind: 'label' | 'annotation',
): Record<string, string> {
	const map: Record<string, string> = readStringMap(env, name, true);
	for (const [key, value] of Object.entries(map)) {
		if (!isQualifiedName(key)) {
			throw new Error(
				`${name}: ${key} is not a valid ${kind} key, which is an optional DNS subdomain prefix and a slash, then up to 63 letters, digits, '-', '_' or '.'`,
			);
		}
		if (isReservedKey(key)) {
			throw new Error(`${name}: ${key} is reserved for Armada or for the adapter itself`);
		}
		// An empty label value is valid, and how a label that only marks something is set.
		if (kind === 'label' && value !== '' && !K8S_NAME.test(value)) {
			throw new Error(
				`${name}: the value of ${key} is not a valid label value, which is empty or up to 63 letters, digits, '-', '_' or '.', starting and ending with a letter or digit`,
			);
		}
	}
	return map;
}

/** Set but empty is refused: it would silently submit pods without the template. */
function readPodTemplate(env: Record<string, string | undefined>): PodTemplate | undefined {
	const path: string | undefined = env.ARMADA_POD_TEMPLATE_FILE;
	if (path === undefined) return undefined;
	if (!path.trim()) throw new Error('ARMADA_POD_TEMPLATE_FILE is empty');
	return loadPodTemplateFile(path, RESERVED_NAMES);
}

/**
 * The variables marimohub reads compute profiles from: the editing list, and
 * (0.5.0 onwards) a separate list for apps. Both use the same syntax.
 */
const PROFILE_VARIABLES = ['MARIMOHUB_COMPUTE_PROFILES', 'MARIMOHUB_COMPUTE_APP_PROFILES'] as const;

/**
 * The GPU types a profile list names, upper-cased as marimohub stores them.
 * marimohub validates the variable in full
 * (`packages/config/src/computeProfiles.ts`), so this only has to find the
 * `gpu=<type>[:<count>]` entries in `name:key=value;…,…`.
 */
function profileGpuTypes(profiles: string | undefined): string[] {
	const types: string[] = [];
	for (const profile of (profiles ?? '').split(',')) {
		const body: string = profile.slice(profile.indexOf(':') + 1);
		for (const pair of body.split(';')) {
			const [key = '', value = ''] = pair.split('=');
			if (key.trim() !== 'gpu') continue;
			const type: string = value.split(':')[0]?.trim().toUpperCase() ?? '';
			if (type !== '') types.push(type);
		}
	}
	return types;
}

/** A day, when neither marimohub nor the environment says otherwise. */
const DEFAULT_MAX_LIFETIME_SECONDS = 24 * 60 * 60;

/**
 * The pod's hard deadline, transcribed from marimohub's `resolveLifetimeBackstop`
 * (`packages/config/src/compute.ts`), which its CoreWeave, E2B and W&B backends use.
 *
 * marimohub's session lifetime is soft: at the deadline its lifecycle sweep moves
 * it 30 minutes on while editors are connected, and otherwise saves the notebook
 * and then tears the session down. A pod deadline equal to it would kill a session
 * marimohub just extended, and race the save of one it is ending. So the pod gets
 * twice the session lifetime unless `ARMADA_KERNEL_MAX_LIFETIME_SECONDS` says
 * otherwise, and a value below the session lifetime is refused: it can only kill
 * sessions before marimohub saves them. marimohub always hands a library adapter
 * a session lifetime (its default is 4 hours); the fallback is for running without
 * marimohub, as the smoke test does.
 */
function readLifetime(
	env: Record<string, string | undefined>,
	sessionSeconds: number | undefined,
): number {
	const name: string = 'ARMADA_KERNEL_MAX_LIFETIME_SECONDS';
	const session: number | undefined =
		sessionSeconds === undefined || sessionSeconds <= 0 ? undefined : Math.ceil(sessionSeconds);
	if (env[name] === undefined)
		return session === undefined ? DEFAULT_MAX_LIFETIME_SECONDS : 2 * session;
	const explicit: number = optionalSeconds(env, name, DEFAULT_MAX_LIFETIME_SECONDS);
	if (session !== undefined && explicit < session) {
		throw new Error(
			`${name} (${String(explicit)}) must be at least marimohub's session lifetime, MARIMOHUB_SESSION_MAX_LIFETIME_SECONDS (${String(session)}): a pod deadline below it kills sessions before marimohub saves them. Leave it unset for twice the session lifetime.`,
		);
	}
	return explicit;
}

/**
 * Far past anything marimohub's own commands do, since a backstop that competes
 * with legitimate work is worse than none. The pod's own `activeDeadlineSeconds`
 * is the outer bound; this catches a wedged command long before it.
 */
const DEFAULT_COMMAND_MAX_SECONDS = 6 * 60 * 60;

/** Long enough for an image pull on a cold node, short enough to fail a wedged queue. */
const DEFAULT_START_TIMEOUT_SECONDS = 5 * 60;

/**
 * The kernel image when `MARIMOHUB_COMPUTE_IMAGE` is unset: the one marimohub's
 * own docs point the variable at, public, and built to its sandbox contract
 * (`sh`, `git`, `uv`, a writable workspace). amd64 only.
 */
export const DEFAULT_IMAGE = 'ghcr.io/marimo-team/marimo-sandbox:latest';

export function readConfig(
	env: Record<string, string | undefined>,
	compute?: AdapterFactoryContext['compute'],
): ArmadaConfig {
	// MARIMOHUB_COMPUTE_IMAGE is a comma-separated list; the first is the default.
	// Unset, it is marimo's published kernel image, as marimohub's kubernetes
	// adapter defaults its own; set but empty is a mistake and refused.
	const image: string | undefined =
		env.MARIMOHUB_COMPUTE_IMAGE === undefined
			? DEFAULT_IMAGE
			: env.MARIMOHUB_COMPUTE_IMAGE.split(',')[0]?.trim();
	if (!image) throw new Error('MARIMOHUB_COMPUTE_IMAGE must contain at least one image');

	const config: ArmadaConfig = {
		url: requiredUrl(env, 'ARMADA_URL'),
		expose: readExposure(env),
		queue: required(env, 'ARMADA_QUEUE'),
		queueByUser: readStringMap(env, 'ARMADA_QUEUE_BY_USER'),
		queueByProject: readStringMap(env, 'ARMADA_QUEUE_BY_PROJECT'),
		namespace: optionalName(env, 'ARMADA_NAMESPACE') ?? 'default',
		priorityClassName: optionalName(env, 'ARMADA_PRIORITY_CLASS'),
		image,
		sandboxHostname: env.MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME,
		port: optionalPort(env, 'ARMADA_KERNEL_PORT', 2718),
		agentImage: required(env, 'ARMADA_AGENT_IMAGE'),
		agentPort: optionalPort(env, 'ARMADA_AGENT_PORT', 8718),
		agentTokenSecret: readTokenSecret(env),
		imagePullSecrets: readImagePullSecrets(env),
		runAsUser: optionalId(env, 'ARMADA_RUN_AS_USER'),
		runAsGroup: optionalId(env, 'ARMADA_RUN_AS_GROUP'),
		fsGroup: optionalId(env, 'ARMADA_FS_GROUP'),
		surfacePorts: readSurfacePorts(env),
		gpuNodeSelectors: readGpuNodeSelectors(env),
		podLabels: readPodMetadata(env, 'ARMADA_POD_LABELS', 'label'),
		podAnnotations: readPodMetadata(env, 'ARMADA_POD_ANNOTATIONS', 'annotation'),
		podTemplate: readPodTemplate(env),
		lookoutUrl: optionalUrl(env, 'ARMADA_LOOKOUT_URL'),
		maxLifetimeSeconds: readLifetime(env, compute?.sessionMaxLifetimeSeconds),
		commandMaxSeconds: optionalSeconds(
			env,
			'ARMADA_COMMAND_MAX_SECONDS',
			DEFAULT_COMMAND_MAX_SECONDS,
			0,
		),
		startTimeoutSeconds: optionalSeconds(
			env,
			'ARMADA_START_TIMEOUT_SECONDS',
			DEFAULT_START_TIMEOUT_SECONDS,
		),
		auth: readAuth(env),
	};
	if (config.agentPort === config.port) {
		throw new Error(
			`ARMADA_AGENT_PORT and ARMADA_KERNEL_PORT are both ${String(config.port)}; the agent and the kernel each need a port`,
		);
	}
	for (const port of config.surfacePorts) {
		if (port === config.agentPort || port === config.port) {
			throw new Error(
				`A surface port (MARIMOHUB_SURFACE_*_PORT) is ${String(port)}, which is the ${port === config.port ? 'kernel' : 'agent'} port; each needs its own`,
			);
		}
	}
	// With a mapping configured, GPU profiles are on, and a profile whose type it
	// does not name would fail every session started on it. Without one, marimohub
	// strips GPUs from every profile itself and says so at startup.
	if (Object.keys(config.gpuNodeSelectors).length > 0) {
		for (const variable of PROFILE_VARIABLES) {
			const unmapped: string[] = profileGpuTypes(env[variable]).filter(
				(type: string) => config.gpuNodeSelectors[type] === undefined,
			);
			if (unmapped.length > 0) {
				throw new Error(
					`${variable} names GPU type ${[...new Set(unmapped)].join(', ')}, which ARMADA_GPU_NODE_SELECTORS does not map; it maps ${Object.keys(config.gpuNodeSelectors).join(', ')}`,
				);
			}
		}
	}
	// marimohub creates sandboxes by id alone on paths that exec and destroy,
	// so once jobs can be in more than one queue, Lookout is the only way to
	// place one of those after a restart (`src/queues.ts`).
	const mappedQueues: string[] = [
		...Object.values(config.queueByUser),
		...Object.values(config.queueByProject),
	].filter((queue: string) => queue !== config.queue);
	if (mappedQueues.length > 0 && config.lookoutUrl === undefined) {
		throw new Error(
			'ARMADA_QUEUE_BY_USER / ARMADA_QUEUE_BY_PROJECT name queues other than ARMADA_QUEUE, which needs ARMADA_LOOKOUT_URL: a sandbox addressed by id alone can only be placed through Lookout',
		);
	}
	return config;
}
