/**
 * Provider Clones
 *
 * Adds extra providers that reuse a built-in provider's models and streaming
 * implementation while keeping their own API key and/or base URL. Useful for a
 * second account, a company gateway, or a proxy in front of an existing
 * provider.
 *
 * Definitions live in `<agent dir>/provider-clones.json`; `/clone-provider`
 * manages the same file interactively.
 */
import {
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Provider,
} from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	ModelRuntime,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
	PROVIDER_ID_PATTERN,
	PROVIDER_ID_PATTERN_TEXT,
	type ProviderCloneDefinition,
	type ProviderCloneStore,
	emptyCloneStore,
	getCloneConfigPath,
	readCloneStore,
	updateCloneStore,
} from "./config.ts";
import { clearConfigValueCache } from "./config-value.ts";
import {
	buildClonedProvider,
	cloneAuthMethods,
	describeCloneCredential,
} from "./provider-clone.ts";

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sameDefinition(a: ProviderCloneDefinition, b: ProviderCloneDefinition): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

export default async function providerClonesExtension(pi: ExtensionAPI): Promise<void> {
	const configPath = getCloneConfigPath(getAgentDir());
	const warnings: string[] = [];
	const sources = new Map<string, Provider>();
	const registered = new Map<string, Provider>();
	let store: ProviderCloneStore = emptyCloneStore();

	// Pristine catalog of the providers Pi ships (plus models.json entries).
	// In-memory stores keep this from reading or writing user credentials.
	try {
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
		});
		for (const provider of runtime.getProviders()) sources.set(provider.id, provider);
	} catch (error) {
		warnings.push(`Cannot load the built-in provider catalog: ${describeError(error)}`);
	}

	try {
		store = await readCloneStore(configPath);
	} catch (error) {
		warnings.push(describeError(error));
	}

	const registerClone = (targetId: string, definition: ProviderCloneDefinition): void => {
		if (sources.has(targetId)) {
			throw new Error(`"${targetId}" is already a built-in provider id`);
		}
		const source = sources.get(definition.source);
		if (!source) {
			throw new Error(`source provider "${definition.source}" is not available in this Pi build`);
		}

		const built = buildClonedProvider({ targetId, definition, source });
		pi.registerProvider(built.provider);
		registered.set(targetId, built.provider);
		for (const warning of built.warnings) {
			warnings.push(`Clone "${targetId}": ${warning}`);
		}
	};

	const unregisterClone = (targetId: string): void => {
		pi.unregisterProvider(targetId);
		registered.delete(targetId);
	};

	for (const [targetId, definition] of Object.entries(store.clones)) {
		try {
			registerClone(targetId, definition);
		} catch (error) {
			warnings.push(`Cannot register provider clone "${targetId}": ${describeError(error)}`);
		}
	}

	let warningsReported = false;
	pi.on("session_start", (_event, ctx) => {
		if (warningsReported) return;
		warningsReported = true;
		for (const warning of new Set(warnings)) ctx.ui.notify(warning, "warning");
	});

	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "quit") return;
		// Reload/new/resume/fork spin up a fresh extension runtime; drop the old
		// registrations so they cannot shadow the ones the new runtime adds.
		for (const [targetId, provider] of [...registered]) {
			if (ctx.modelRegistry.getProvider(targetId) !== provider) continue;
			try {
				unregisterClone(targetId);
			} catch (error) {
				ctx.ui.notify(
					`Failed to unload provider clone "${targetId}": ${describeError(error)}`,
					"warning",
				);
			}
		}
	});

	// ---------------------------------------------------------------------
	// Commands
	// ---------------------------------------------------------------------

	function suggestTargetId(sourceId: string): string {
		const taken = (id: string) => sources.has(id) || store.clones[id] !== undefined;
		const base = `${sourceId}-clone`;
		if (!taken(base)) return base;
		for (let index = 2; ; index += 1) {
			const candidate = `${base}-${index}`;
			if (!taken(candidate)) return candidate;
		}
	}

	function validateNewTargetId(targetId: string, sourceId: string): string | undefined {
		if (!targetId) return "A provider id is required.";
		if (!PROVIDER_ID_PATTERN.test(targetId)) {
			return `Provider id must match ${PROVIDER_ID_PATTERN_TEXT}.`;
		}
		if (targetId === sourceId) return "A clone cannot reuse its source provider id.";
		if (sources.has(targetId)) return `"${targetId}" is a built-in provider id.`;
		if (store.clones[targetId]) return `A clone named "${targetId}" already exists.`;
		return undefined;
	}

	function reportWarnings(ctx: ExtensionContext, fromIndex: number): void {
		for (const warning of new Set(warnings.slice(fromIndex))) ctx.ui.notify(warning, "warning");
	}

	async function runWizard(ctx: ExtensionCommandContext): Promise<void> {
		const candidates = [...sources.values()]
			.filter((provider) => provider.getModels().length > 0)
			.sort((a, b) => `${a.name} ${a.id}`.localeCompare(`${b.name} ${b.id}`));
		if (candidates.length === 0) {
			ctx.ui.notify("No built-in providers with models are available to clone.", "warning");
			return;
		}

		const labels = candidates.map((provider) => `${provider.name} (${provider.id})`);
		const choice = await ctx.ui.select("Provider to clone:", labels);
		if (choice === undefined) return;
		const source = candidates[labels.indexOf(choice)];
		if (!source) return;

		const targetIdInput = await ctx.ui.input(
			`New provider id (cloning ${source.id})`,
			suggestTargetId(source.id),
		);
		if (targetIdInput === undefined) return;
		const targetId = targetIdInput.trim();

		const targetIdError = validateNewTargetId(targetId, source.id);
		if (targetIdError) {
			ctx.ui.notify(targetIdError, "error");
			return;
		}

		const nameInput = await ctx.ui.input("Display name", `${source.name} (${targetId})`);
		if (nameInput === undefined) return;

		const baseUrlInput = await ctx.ui.input(
			`Base URL (empty keeps ${source.baseUrl ?? "the built-in endpoints"})`,
			"",
		);
		if (baseUrlInput === undefined) return;

		const authChoices: { id: "oauth" | "login" | "env" | "literal"; label: string }[] = [];
		if (source.auth.oauth) {
			authChoices.push({
				id: "oauth",
				label: `Subscription / account sign-in later (/login ${targetId})`,
			});
		}
		if (source.auth.apiKey || !source.auth.oauth) {
			authChoices.push(
				{ id: "login", label: `Store an API key later with /login ${targetId} (recommended)` },
				{ id: "env", label: "Environment variable, ${VAR} or !command reference" },
				{ id: "literal", label: "Literal API key (stored in provider-clones.json)" },
			);
		}
		const authChoiceLabel = await ctx.ui.select(
			"How should the clone authenticate?",
			authChoices.map((choice) => choice.label),
		);
		if (authChoiceLabel === undefined) return;
		const authChoice = authChoices.find((choice) => choice.label === authChoiceLabel);
		if (!authChoice) return;

		let apiKey: string | undefined;
		if (authChoice.id === "env") {
			const reference = await ctx.ui.input("API key reference", "$MY_PROVIDER_API_KEY");
			if (reference === undefined) return;
			apiKey = reference.trim() || undefined;
			if (!apiKey) ctx.ui.notify(`No reference entered; use /login ${targetId} instead.`, "warning");
		} else if (authChoice.id === "literal") {
			const literal = await ctx.ui.input(
				"API key (written as plain text to provider-clones.json)",
				"",
			);
			if (literal === undefined) return;
			apiKey = literal.trim() || undefined;
		}

		const definition: ProviderCloneDefinition = { source: source.id };
		if (source.auth.oauth) definition.auth = authChoice.id === "oauth" ? "oauth" : "apiKey";
		if (nameInput.trim()) definition.name = nameInput.trim();
		if (baseUrlInput.trim()) definition.baseUrl = baseUrlInput.trim();
		if (apiKey) definition.apiKey = apiKey;

		try {
			await updateCloneStore((current) => {
				if (current.clones[targetId]) {
					throw new Error(`A clone named "${targetId}" appeared while editing. Try again.`);
				}
				return { version: 1, clones: { ...current.clones, [targetId]: definition } };
			}, configPath);
		} catch (error) {
			ctx.ui.notify(describeError(error), "error");
			return;
		}

		const warningIndex = warnings.length;
		try {
			registerClone(targetId, definition);
			store.clones[targetId] = definition;
		} catch (error) {
			await updateCloneStore((current) => {
				const clones = { ...current.clones };
				delete clones[targetId];
				return { version: 1, clones };
			}, configPath).catch(() => undefined);
			ctx.ui.notify(
				`Saved the definition but could not register the clone: ${describeError(error)}`,
				"error",
			);
			return;
		}

		clearConfigValueCache();
		reportWarnings(ctx, warningIndex);
		const nextStep =
			definition.auth === "oauth"
				? `Run /login ${targetId} to sign in, then pick a model with /model.`
				: definition.apiKey
					? "Pick a model with /model."
					: `Run /login ${targetId} to store its key, then pick a model with /model.`;
		ctx.ui.notify(
			`Provider clone "${targetId}" registered from "${source.id}". ${nextStep}`,
			"info",
		);
	}

	async function showList(ctx: ExtensionContext): Promise<void> {
		const entries = Object.entries(store.clones).sort(([a], [b]) => a.localeCompare(b));
		if (entries.length === 0) {
			ctx.ui.notify(`No provider clones defined.\nConfig: ${configPath}`, "info");
			return;
		}

		const lines: string[] = [`Provider clones (${configPath}):`];
		for (const [targetId, definition] of entries) {
			const source = sources.get(definition.source);
			const status = ctx.modelRegistry.getProviderAuthStatus(targetId);
			const active = registered.get(targetId);
			const methods = source ? cloneAuthMethods(definition, source) : undefined;
			const clonedModels = active ? (active.getAllModels?.() ?? active.getModels()).length : undefined;
			const origin = definition.name ?? `${source?.name ?? definition.source} (${targetId})`;

			const authParts: string[] = [];
			if (methods?.oauth ?? (definition.auth === "oauth")) {
				authParts.push("subscription sign-in (/login)");
			}
			if (methods?.apiKey ?? (definition.auth !== "oauth")) {
				authParts.push(describeCloneCredential(definition));
			}

			lines.push("");
			lines.push(`${registered.has(targetId) ? "●" : "○"} ${targetId}  →  ${definition.source}`);
			lines.push(`    name: ${origin}`);
			lines.push(`    baseUrl: ${definition.baseUrl ?? "source default"}`);
			lines.push(
				`    auth: ${authParts.join(" + ")}${
					status?.configured ? " [configured]" : " [login required]"
				}`,
			);
			if (definition.models?.length) lines.push(`    models: ${definition.models.join(", ")}`);
			else if (clonedModels !== undefined) lines.push(`    models: all ${clonedModels} source models`);
			if (definition.inheritSourceKey) lines.push("    inheritSourceKey: true");
		}
		lines.push("");
		lines.push("Edit the file for headers or model filters, then run /clone-provider reload.");

		ctx.ui.notify(lines.join("\n"), "info");
	}

	async function reloadFromDisk(ctx: ExtensionContext): Promise<void> {
		let next: ProviderCloneStore;
		try {
			next = await readCloneStore(configPath);
		} catch (error) {
			ctx.ui.notify(describeError(error), "error");
			return;
		}
		clearConfigValueCache();

		const removed: string[] = [];
		const added: string[] = [];
		const updated: string[] = [];
		const failed: string[] = [];
		const warningIndex = warnings.length;

		for (const targetId of [...registered.keys()]) {
			if (next.clones[targetId]) continue;
			try {
				unregisterClone(targetId);
				removed.push(targetId);
			} catch (error) {
				warnings.push(`Cannot unregister provider clone "${targetId}": ${describeError(error)}`);
			}
		}

		for (const [targetId, definition] of Object.entries(next.clones)) {
			const previous = store.clones[targetId];
			if (previous && sameDefinition(previous, definition) && registered.has(targetId)) continue;
			try {
				registerClone(targetId, definition);
				(previous ? updated : added).push(targetId);
			} catch (error) {
				failed.push(`${targetId}: ${describeError(error)}`);
			}
		}

		store = next;
		reportWarnings(ctx, warningIndex);

		const activeRemoved = ctx.model !== undefined && removed.includes(ctx.model.provider);
		const summary = [
			added.length ? `added: ${added.join(", ")}` : undefined,
			updated.length ? `updated: ${updated.join(", ")}` : undefined,
			removed.length ? `removed: ${removed.join(", ")}` : undefined,
			failed.length ? `failed: ${failed.join("; ")}` : undefined,
		].filter(Boolean);

		if (summary.length === 0) {
			ctx.ui.notify("Provider clones are already up to date.", "info");
			return;
		}
		ctx.ui.notify(
			`Reloaded provider clones — ${summary.join(" | ")}` +
				(activeRemoved ? ". The active provider was removed; choose another model with /model." : ""),
			failed.length || activeRemoved ? "warning" : "info",
		);
	}

	async function deleteClone(ctx: ExtensionCommandContext, rawTargetId: string): Promise<void> {
		const ids = Object.keys(store.clones).sort((a, b) => a.localeCompare(b));
		if (ids.length === 0) {
			ctx.ui.notify("No provider clones are defined.", "warning");
			return;
		}

		let targetId = rawTargetId.trim();
		if (!targetId) {
			const choice = await ctx.ui.select("Delete which provider clone?", ids);
			if (choice === undefined) return;
			targetId = choice;
		}

		const definition = store.clones[targetId];
		if (!definition) {
			ctx.ui.notify(`No provider clone named "${targetId}" is defined.`, "error");
			return;
		}

		const isActive = ctx.model?.provider === targetId;
		const confirmed = await ctx.ui.confirm(
			"Delete provider clone?",
			`Remove "${targetId}" (cloned from "${definition.source}")?\n\n` +
				"The definition is deleted and the provider is unregistered. " +
				`A credential Pi stored for this provider id is kept; use /logout ${targetId} to remove it.` +
				(isActive
					? "\n\nThis is the active provider. Choose another model with /model before sending another prompt."
					: ""),
		);
		if (!confirmed) return;

		try {
			await updateCloneStore((current) => {
				const clones = { ...current.clones };
				delete clones[targetId];
				return { version: 1, clones };
			}, configPath);
		} catch (error) {
			ctx.ui.notify(describeError(error), "error");
			return;
		}

		delete store.clones[targetId];
		if (registered.has(targetId)) {
			try {
				unregisterClone(targetId);
			} catch (error) {
				ctx.ui.notify(
					`Removed "${targetId}" from the config but could not unregister it: ${describeError(error)}`,
					"warning",
				);
				return;
			}
		}

		ctx.ui.notify(
			`Provider clone "${targetId}" deleted.` +
				(isActive ? " Choose another model with /model before continuing." : ""),
			"info",
		);
	}

	pi.registerCommand("clone-provider", {
		description: "Clone a built-in provider with its own API key or base URL",
		getArgumentCompletions: (prefix) =>
			["list", "reload", "delete"]
				.filter((name) => name.startsWith(prefix.trim()))
				.map((name) => ({
					value: name,
					label: name,
					description:
						name === "list"
							? "Show configured clones and their auth status"
							: name === "reload"
								? "Re-read provider-clones.json"
								: "Delete a provider clone",
				})),
		handler: async (args, ctx) => {
			await ctx.waitForIdle();
			const [subcommand = "", ...rest] = args.trim().split(/\s+/);

			switch (subcommand.toLowerCase()) {
				case "":
					await runWizard(ctx);
					return;
				case "list":
					await showList(ctx);
					return;
				case "reload":
					await reloadFromDisk(ctx);
					return;
				case "delete":
				case "remove":
					await deleteClone(ctx, rest[0] ?? "");
					return;
				default:
					ctx.ui.notify(
						`Unknown /clone-provider subcommand "${subcommand}". Use: /clone-provider, list, reload, delete <id>.`,
						"warning",
					);
			}
		},
	});
}
