/**
 * Build a cloned `Provider` from an existing one.
 *
 * The clone reuses the source provider's model catalog, API implementation,
 * request conversion, and streaming behavior. It replaces the provider id and
 * keeps its own credential scope, so a second API key (or a gateway base URL)
 * can coexist with the built-in provider.
 */
import type {
	Api,
	ApiKeyAuth,
	AnyModel,
	AuthContext,
	Model,
	Provider,
	ProviderAuth,
} from "@earendil-works/pi-ai";
import type { ProviderCloneDefinition } from "./config.ts";
import {
	type ConfigValueContext,
	isCommandConfigValue,
	missingConfigValueEnvNames,
	resolveConfigValue,
	resolveConfigValueHeaders,
} from "./config-value.ts";
import { bridgeStream, toSourceContext, toSourceModel } from "./stream-bridge.ts";

type InheritedResolveInput = Parameters<ApiKeyAuth["resolve"]>[0];

export class ProviderCloneError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "ProviderCloneError";
	}
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function modelKey(model: AnyModel): string {
	return `${model.type ?? "chat"}:${model.id}`;
}

function mergeHeaders(
	first: Record<string, string> | undefined,
	second: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!first && !second) return undefined;
	const merged: Record<string, string> = { ...first, ...second };
	return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeEnv(
	first: Record<string, string> | undefined,
	second: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!first && !second) return undefined;
	const merged: Record<string, string> = { ...first, ...second };
	return Object.keys(merged).length > 0 ? merged : undefined;
}

interface ModelSelection {
	includes: Set<string>;
	excludes: Set<string>;
}

function parseModelSelection(selectors: readonly string[] | undefined): ModelSelection {
	const includes = new Set<string>();
	const excludes = new Set<string>();
	for (const selector of selectors ?? []) {
		if (selector.startsWith("!")) excludes.add(selector.slice(1));
		else includes.add(selector);
	}
	return { includes, excludes };
}

function selectsModel(selection: ModelSelection, modelId: string): boolean {
	if (selection.excludes.has(modelId)) return false;
	return selection.includes.size === 0 || selection.includes.has(modelId);
}

function valueContext(ctx: AuthContext): ConfigValueContext {
	return { env: (name) => ctx.env(name) };
}

/**
 * Clone auth is a static API key with its own credential scope.
 *
 * Resolution order: `apiKey` from the clone config, then the key stored by
 * `/login <clone id>`, then (only with `inheritSourceKey`) the source
 * provider's own credentials. Provider-scoped environment values and headers
 * from the source are inherited, but never its API key.
 */
function createCloneAuth(
	source: Provider,
	targetId: string,
	definition: ProviderCloneDefinition,
): ProviderAuth {
	const inherited = source.auth.apiKey;
	const rawKey = definition.apiKey;
	const inheritSourceKey = definition.inheritSourceKey === true;

	const resolveInherited = async (
		input: InheritedResolveInput,
	): Promise<Awaited<ReturnType<ApiKeyAuth["resolve"]>>> => {
		if (!inherited) return undefined;
		try {
			return await inherited.resolve(input);
		} catch {
			// A source provider that cannot resolve ambient auth must not break the clone.
			return undefined;
		}
	};

	const apiKey: ApiKeyAuth = {
		name: `${source.name} API key (clone)`,
		login: async (interaction) => {
			const key = (
				await interaction.prompt({
					type: "secret",
					message: `Enter API key for ${targetId}`,
				})
			).trim();
			if (!key) throw new Error("An API key is required.");
			return { type: "api_key", key };
		},
		check: async (input) => {
			if (rawKey !== undefined) {
				if (isCommandConfigValue(rawKey)) {
					return { type: "api_key", source: "configured key command" };
				}
				const missing = await missingConfigValueEnvNames(rawKey, valueContext(input.ctx));
				if (missing.length === 0) return { type: "api_key", source: "configured API key" };
			}

			if (input.credential?.key) return { type: "api_key", source: "stored credential" };
			if (!inheritSourceKey) return undefined;

			if (inherited?.check) return inherited.check(input);
			const inheritedResult = await resolveInherited(input);
			return inheritedResult
				? { type: "api_key", source: inheritedResult.source ?? "source provider" }
				: undefined;
		},
		resolve: async (input) => {
			const values = valueContext(input.ctx);
			const inheritedResult = await resolveInherited(input);
			const env = mergeEnv(inheritedResult?.env, input.credential?.env);
			const headers = mergeHeaders(
				inheritedResult?.auth.headers,
				await resolveConfigValueHeaders(definition.headers, values),
			);

			let key: string | undefined;
			let sourceLabel: string | undefined;

			if (rawKey !== undefined) {
				key = await resolveConfigValue(rawKey, values);
				if (key !== undefined) sourceLabel = "configured API key";
			}
			if (key === undefined && input.credential?.key) {
				key = input.credential.key;
				sourceLabel = "stored credential";
			}
			if (key === undefined && inheritSourceKey) {
				key = inheritedResult?.auth.apiKey;
				if (key !== undefined) sourceLabel = inheritedResult?.source ?? "source provider";
			}
			if (key === undefined) return undefined;

			// A per-credential source base URL (e.g. subscription endpoints) is
			// kept only when the clone does not override the endpoint itself.
			const baseUrl = definition.baseUrl ? undefined : inheritedResult?.auth.baseUrl;

			return {
				auth: {
					apiKey: key,
					...(headers ? { headers } : {}),
					...(baseUrl ? { baseUrl } : {}),
				},
				...(env ? { env } : {}),
				...(sourceLabel ? { source: sourceLabel } : {}),
			};
		},
	};

	return { apiKey };
}

export interface BuildClonedProviderOptions {
	targetId: string;
	definition: ProviderCloneDefinition;
	source: Provider;
}

export interface BuiltClonedProvider {
	provider: Provider;
	warnings: string[];
}

export function buildClonedProvider(options: BuildClonedProviderOptions): BuiltClonedProvider {
	const { source, targetId, definition } = options;
	const sourceId = source.id;
	const warnings: string[] = [];

	const baseUrlOverride = definition.baseUrl;
	const selection = parseModelSelection(definition.models);
	const overriddenHeaderNames = new Set(
		Object.keys(definition.headers ?? {}).map((name) => name.toLowerCase()),
	);

	let sourceChatModels: readonly Model<Api>[];
	try {
		sourceChatModels = source.getModels();
	} catch (error) {
		throw new ProviderCloneError(
			`Cannot clone provider "${sourceId}": reading its models failed: ${describeError(error)}`,
			{ cause: error },
		);
	}
	const sourceAllModels: readonly AnyModel[] = source.getAllModels?.() ?? sourceChatModels;

	// Validate the include list once so typos show up as a startup warning.
	if (selection.includes.size > 0) {
		const known = new Set<string>();
		for (const model of sourceAllModels) known.add(model.id);
		for (const id of selection.includes) {
			if (!known.has(id)) {
				warnings.push(`Model "${id}" is not provided by "${sourceId}" and will be ignored.`);
			}
		}
	}

	if (sourceAllModels.length === 0) {
		throw new ProviderCloneError(`Cannot clone provider "${sourceId}": it has no models.`);
	}

	const exposedAllModels = sourceAllModels.filter((model) => selectsModel(selection, model.id));
	if (exposedAllModels.length === 0) {
		throw new ProviderCloneError(
			`Cannot clone provider "${sourceId}": no model matches the configured "models" selection.`,
		);
	}

	if (source.auth.apiKey === undefined) {
		warnings.push(
			`Provider "${sourceId}" has no API-key auth; the clone only supports a static API key, so requests may fail.`,
		);
	}

	function rewrite<T extends AnyModel>(model: T): T {
		const rewritten: T = { ...model, provider: targetId };
		if (baseUrlOverride) rewritten.baseUrl = baseUrlOverride;
		if (overriddenHeaderNames.size > 0 && model.headers) {
			const headers = Object.fromEntries(
				Object.entries(model.headers).filter(([name]) => !overriddenHeaderNames.has(name.toLowerCase())),
			);
			if (Object.keys(headers).length > 0) rewritten.headers = headers;
			else delete (rewritten as { headers?: Record<string, string> }).headers;
		}
		return rewritten;
	}

	function rewriteAll<T extends AnyModel>(models: readonly T[]): T[] {
		return models.filter((model) => selectsModel(selection, model.id)).map(rewrite);
	}

	const scopeForSource = <T extends AnyModel>(model: T): T =>
		({ ...model, provider: sourceId }) as T;

	const name = definition.name ?? `${source.name} (${targetId})`;

	const provider = {
		id: targetId,
		name,
		...(baseUrlOverride === undefined && source.baseUrl === undefined
			? {}
			: { baseUrl: baseUrlOverride ?? source.baseUrl }),
		...(source.headers === undefined ? {} : { headers: source.headers }),
		auth: createCloneAuth(source, targetId, definition),

		getModels: () => rewriteAll(source.getModels()),

		...(source.getAllModels
			? { getAllModels: () => rewriteAll(source.getAllModels!()) }
			: {}),

		...(source.filterModels
			? {
					filterModels(models, credential) {
						const allowed = new Set(
							source
								.filterModels!(models.map(scopeForSource), credential)
								.map((model) => modelKey(model)),
						);
						return models.filter((model) => allowed.has(modelKey(model)));
					},
				}
			: {}),

		...(source.filterAllModels
			? {
					filterAllModels(models, credential) {
						const allowed = new Set(
							source
								.filterAllModels!(models.map(scopeForSource), credential)
								.map((model) => modelKey(model)),
						);
						return models.filter((model) => allowed.has(modelKey(model)));
					},
				}
			: {}),

		stream(model, context, options) {
			const sourceModel = toSourceModel(model, sourceId);
			return bridgeStream(
				() => source.stream(sourceModel, toSourceContext(context, sourceId, targetId), options),
				{
					sourceId,
					targetId,
					targetModel: model,
					signal: options?.signal,
				},
			);
		},

		streamSimple(model, context, options) {
			const sourceModel = toSourceModel(model, sourceId);
			return bridgeStream(
				() =>
					source.streamSimple(sourceModel, toSourceContext(context, sourceId, targetId), options),
				{ sourceId, targetId, targetModel: model, signal: options?.signal },
			);
		},

		...(source.fetchDeferred
			? {
					fetchDeferred(model, handle, options) {
						return bridgeStream(
							() => source.fetchDeferred!(toSourceModel(model, sourceId), handle, options),
							{
								sourceId,
								targetId,
								targetModel: model,
								signal: (options as { signal?: AbortSignal } | undefined)?.signal,
							},
						);
					},
				}
			: {}),

		...(source.cancelDeferred
			? {
					cancelDeferred(model, handle, options) {
						return source.cancelDeferred!(toSourceModel(model, sourceId), handle, options);
					},
				}
			: {}),

		...(source.generateImages
			? {
					generateImages(model, context, options) {
						return source.generateImages!(
							{ ...model, provider: sourceId },
							context,
							options,
						);
					},
				}
			: {}),

		...(source.classify
			? {
					classify(model, context, options) {
						return source.classify!({ ...model, provider: sourceId }, context, options);
					},
				}
			: {}),
	} satisfies Provider;

	return { provider, warnings };
}

/** Short description of where a clone's API key comes from. */
export function describeCloneCredential(definition: ProviderCloneDefinition): string {
	if (definition.apiKey === undefined) {
		return definition.inheritSourceKey
			? "source provider credentials (or /login)"
			: "stored credential (/login)";
	}
	if (isCommandConfigValue(definition.apiKey)) return `command ${definition.apiKey}`;
	if (definition.apiKey.startsWith("$")) return definition.apiKey;
	return "literal key in config file";
}
