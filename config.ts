/**
 * Persistent definition store for provider clones.
 *
 * The file is `<agent dir>/provider-clones.json` (`~/.pi/agent/` by default,
 * `PI_CODING_AGENT_DIR` overrides it). It is hand-editable, so reads are
 * strict: a malformed file is reported instead of silently half-applied.
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const CLONE_CONFIG_FILENAME = "provider-clones.json";
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;
export const PROVIDER_ID_PATTERN_TEXT = "^[a-z0-9][a-z0-9._-]*$";

/** One cloned provider definition, keyed by target provider id in the store. */
export interface ProviderCloneDefinition {
	/** Provider id whose built-in models, API implementation and auth shape are reused. */
	source: string;
	/** Display name shown in `/model`. Defaults to `<source name> (<target id>)`. */
	name?: string;
	/** Base URL override for the provider and every cloned model. */
	baseUrl?: string;
	/**
	 * Auth methods the clone exposes. `auto` (default) mirrors the source:
	 * API key when the source has one (or one is configured here), OAuth when
	 * the source supports it. `apiKey`/`oauth` restrict the clone to one method.
	 */
	auth?: "auto" | "apiKey" | "oauth";
	/** API key reference: literal, `$ENV`, `${ENV}` or `!command`. */
	apiKey?: string;
	/** Extra request headers; values use the same `$ENV` / `!command` syntax. */
	headers?: Record<string, string>;
	/** Model id selection. Plain ids include, ids prefixed with `!` exclude. */
	models?: string[];
	/** Fall back to the source provider's credentials when no clone credential resolves. */
	inheritSourceKey?: boolean;
}

export interface ProviderCloneStore {
	version: 1;
	clones: Record<string, ProviderCloneDefinition>;
}

const DEFINITION_KEYS = new Set([
	"source",
	"name",
	"baseUrl",
	"auth",
	"apiKey",
	"headers",
	"models",
	"inheritSourceKey",
]);
const AUTH_POLICIES = ["auto", "apiKey", "oauth"] as const;
type AuthPolicy = (typeof AUTH_POLICIES)[number];
const STORE_KEYS = new Set(["$schema", "version", "clones"]);

export class CloneConfigError extends Error {
	readonly configPath: string;

	constructor(message: string, configPath: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "CloneConfigError";
		this.configPath = configPath;
	}
}

export function getCloneConfigPath(agentDirectory = getAgentDir()): string {
	return join(agentDirectory, CLONE_CONFIG_FILENAME);
}

export function emptyCloneStore(): ProviderCloneStore {
	return { version: 1, clones: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function optionalString(value: unknown, label: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`${label} must be a string`);
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseHeaders(value: unknown, label: string): Record<string, string> | undefined {
	if (value === undefined || value === null) return undefined;
	if (!isRecord(value)) throw new Error(`${label} must be an object of header name to value`);

	const headers: Record<string, string> = {};
	for (const [name, raw] of Object.entries(value)) {
		if (!name.trim()) throw new Error(`${label} contains an empty header name`);
		if (typeof raw !== "string") throw new Error(`${label}.${name} must be a string`);
		headers[name] = raw;
	}
	return Object.keys(headers).length > 0 ? headers : undefined;
}

function parseModelSelectors(value: unknown, label: string): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) throw new Error(`${label} must be an array of model ids`);

	const selectors: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") throw new Error(`${label} entries must be strings`);
		const selector = entry.trim();
		if (selector === "" || selector === "!") {
			throw new Error(`${label} contains an empty model id`);
		}
		if (!selectors.includes(selector)) selectors.push(selector);
	}
	return selectors.length > 0 ? selectors : undefined;
}

function parseDefinition(targetId: string, value: unknown): ProviderCloneDefinition {
	const label = `clones.${targetId}`;
	if (!isRecord(value)) throw new Error(`${label} must be an object`);

	for (const key of Object.keys(value)) {
		if (!DEFINITION_KEYS.has(key)) {
			throw new Error(`${label} has an unknown field "${key}"`);
		}
	}

	const source = optionalString(value.source, `${label}.source`);
	if (!source) throw new Error(`${label}.source is required`);
	if (!PROVIDER_ID_PATTERN.test(source)) {
		throw new Error(`${label}.source must match ${PROVIDER_ID_PATTERN_TEXT}`);
	}

	const definition: ProviderCloneDefinition = { source };

	definition.name = optionalString(value.name, `${label}.name`);
	definition.baseUrl = optionalString(value.baseUrl, `${label}.baseUrl`);

	const auth = optionalString(value.auth, `${label}.auth`);
	if (auth !== undefined) {
		if (!AUTH_POLICIES.includes(auth as AuthPolicy)) {
			throw new Error(`${label}.auth must be one of "auto", "apiKey", "oauth"`);
		}
		definition.auth = auth as AuthPolicy;
	}

	const apiKey = optionalString(value.apiKey, `${label}.apiKey`);
	definition.apiKey = apiKey;

	definition.headers = parseHeaders(value.headers, `${label}.headers`);
	definition.models = parseModelSelectors(value.models, `${label}.models`);

	if (value.inheritSourceKey !== undefined) {
		if (typeof value.inheritSourceKey !== "boolean") {
			throw new Error(`${label}.inheritSourceKey must be a boolean`);
		}
		definition.inheritSourceKey = value.inheritSourceKey;
	}

	if (definition.auth === "oauth" && definition.apiKey !== undefined) {
		throw new Error(`${label}.apiKey cannot be combined with auth "oauth"`);
	}
	if (definition.auth === "oauth" && definition.inheritSourceKey === true) {
		throw new Error(`${label}.inheritSourceKey cannot be combined with auth "oauth"`);
	}

	// Keep the store free of explicit `undefined` values for stable diffs.
	for (const key of Object.keys(definition) as (keyof ProviderCloneDefinition)[]) {
		if (definition[key] === undefined) delete definition[key];
	}

	return definition;
}

export function parseCloneStore(value: unknown): ProviderCloneStore {
	if (!isRecord(value)) throw new Error("the file must contain a JSON object");

	for (const key of Object.keys(value)) {
		if (!STORE_KEYS.has(key)) throw new Error(`unknown top-level field "${key}"`);
	}
	if (value.version !== 1) throw new Error(`unsupported version "${String(value.version)}" (expected 1)`);
	if (!isRecord(value.clones)) throw new Error(`"clones" must be an object keyed by provider id`);

	const clones: Record<string, ProviderCloneDefinition> = {};
	for (const [targetId, raw] of Object.entries(value.clones)) {
		if (!PROVIDER_ID_PATTERN.test(targetId)) {
			throw new Error(`clone id "${targetId}" must match ${PROVIDER_ID_PATTERN_TEXT}`);
		}
		const definition = parseDefinition(targetId, raw);
		if (definition.source === targetId) {
			throw new Error(`clones.${targetId} cannot clone its own provider id`);
		}
		clones[targetId] = definition;
	}

	return sortCloneStore({ version: 1, clones });
}

export function sortCloneStore(store: ProviderCloneStore): ProviderCloneStore {
	const clones: Record<string, ProviderCloneDefinition> = {};
	for (const targetId of Object.keys(store.clones).sort((a, b) => a.localeCompare(b))) {
		clones[targetId] = store.clones[targetId]!;
	}
	return { version: 1, clones };
}

function isMissingFileError(error: unknown): boolean {
	return isRecord(error) && error.code === "ENOENT";
}

/** Read the store. A missing file is an empty store; invalid content throws. */
export async function readCloneStore(configPath = getCloneConfigPath()): Promise<ProviderCloneStore> {
	let contents: string;
	try {
		contents = await readFile(configPath, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return emptyCloneStore();
		throw new CloneConfigError(
			`Cannot read provider clones from ${configPath}: ${describeError(error)}`,
			configPath,
			{ cause: error },
		);
	}

	try {
		return parseCloneStore(JSON.parse(contents) as unknown);
	} catch (error) {
		throw new CloneConfigError(
			`Invalid provider clones file ${configPath}: ${describeError(error)}`,
			configPath,
			{ cause: error },
		);
	}
}

export function serializeCloneStore(store: ProviderCloneStore): string {
	return `${JSON.stringify(sortCloneStore(store), null, 2)}\n`;
}

/** Validate, then atomically replace the file with owner-only permissions. */
export async function writeCloneStore(
	store: ProviderCloneStore,
	configPath = getCloneConfigPath(),
): Promise<ProviderCloneStore> {
	let validated: ProviderCloneStore;
	try {
		validated = parseCloneStore(store as unknown);
	} catch (error) {
		throw new CloneConfigError(
			`Refusing to write invalid provider clones to ${configPath}: ${describeError(error)}`,
			configPath,
			{ cause: error },
		);
	}

	const directory = dirname(configPath);
	const temporaryPath = join(
		directory,
		`.${CLONE_CONFIG_FILENAME}.${process.pid}.${randomUUID()}.tmp`,
	);

	try {
		await mkdir(directory, { recursive: true });
		await writeFile(temporaryPath, serializeCloneStore(validated), {
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		await chmod(temporaryPath, 0o600);
		await rename(temporaryPath, configPath);
	} catch (error) {
		await unlink(temporaryPath).catch(() => undefined);
		throw new CloneConfigError(
			`Cannot write provider clones to ${configPath}: ${describeError(error)}`,
			configPath,
			{ cause: error },
		);
	}

	return validated;
}

/** Read-modify-write without clobbering concurrent manual edits. */
export async function updateCloneStore(
	mutate: (current: ProviderCloneStore) => ProviderCloneStore,
	configPath = getCloneConfigPath(),
): Promise<ProviderCloneStore> {
	const current = await readCloneStore(configPath);
	return writeCloneStore(mutate(current), configPath);
}
