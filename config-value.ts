/**
 * Resolve configuration values written in `provider-clones.json`.
 *
 * The syntax is the one `models.json` uses:
 *
 * - `$NAME` / `${NAME}` read an environment variable. If any referenced
 *   variable is missing the value does not resolve.
 * - A leading `!command` runs a shell command and uses its trimmed stdout.
 * - `$$` emits a literal `$`, `$!` emits a literal leading `!`.
 * - Anything else is a literal value.
 */
import { execSync } from "node:child_process";

/** Only `env()` is needed from the auth context, which keeps this testable. */
export interface ConfigValueContext {
	env(name: string): Promise<string | undefined>;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const COMMAND_TIMEOUT_MS = 10_000;

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };

/** Command output is cached for the process lifetime, like `models.json` values. */
const commandCache = new Map<string, string | undefined>();

export function clearConfigValueCache(): void {
	commandCache.clear();
}

export function isCommandConfigValue(raw: string): boolean {
	return raw.startsWith("!") && raw.length > 1;
}

function pushLiteral(parts: TemplatePart[], value: string): void {
	if (!value) return;
	const previous = parts[parts.length - 1];
	if (previous?.type === "literal") {
		previous.value += value;
		return;
	}
	parts.push({ type: "literal", value });
}

export function parseConfigTemplate(raw: string): TemplatePart[] {
	const parts: TemplatePart[] = [];
	let index = 0;

	while (index < raw.length) {
		const dollar = raw.indexOf("$", index);
		if (dollar < 0) {
			pushLiteral(parts, raw.slice(index));
			break;
		}

		pushLiteral(parts, raw.slice(index, dollar));
		const next = raw[dollar + 1];

		if (next === "$" || next === "!") {
			pushLiteral(parts, next);
			index = dollar + 2;
			continue;
		}

		if (next === "{") {
			const end = raw.indexOf("}", dollar + 2);
			if (end < 0) {
				pushLiteral(parts, "$");
				index = dollar + 1;
				continue;
			}
			const name = raw.slice(dollar + 2, end);
			if (ENV_NAME_RE.test(name)) {
				parts.push({ type: "env", name });
			} else {
				pushLiteral(parts, raw.slice(dollar, end + 1));
			}
			index = end + 1;
			continue;
		}

		const match = raw.slice(dollar + 1).match(ENV_NAME_PREFIX_RE);
		if (match) {
			parts.push({ type: "env", name: match[0] });
			index = dollar + 1 + match[0].length;
			continue;
		}

		pushLiteral(parts, "$");
		index = dollar + 1;
	}

	return parts;
}

/** Environment variables referenced by a non-command value, in order. */
export function configValueEnvNames(raw: string): string[] {
	if (isCommandConfigValue(raw)) return [];
	const names: string[] = [];
	for (const part of parseConfigTemplate(raw)) {
		if (part.type === "env" && !names.includes(part.name)) names.push(part.name);
	}
	return names;
}

async function lookupEnv(ctx: ConfigValueContext, name: string): Promise<string | undefined> {
	const value = await ctx.env(name);
	return value ?? process.env[name];
}

export async function missingConfigValueEnvNames(
	raw: string,
	ctx: ConfigValueContext,
): Promise<string[]> {
	const missing: string[] = [];
	for (const name of configValueEnvNames(raw)) {
		if ((await lookupEnv(ctx, name)) === undefined) missing.push(name);
	}
	return missing;
}

function runCommand(command: string): string | undefined {
	if (commandCache.has(command)) return commandCache.get(command);

	let value: string | undefined;
	try {
		const output = execSync(command, {
			encoding: "utf-8",
			timeout: COMMAND_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "ignore"],
		});
		value = output.trim() || undefined;
	} catch {
		value = undefined;
	}

	commandCache.set(command, value);
	return value;
}

/** Resolve one value. Returns `undefined` when it cannot be resolved. */
export async function resolveConfigValue(
	raw: string,
	ctx: ConfigValueContext,
): Promise<string | undefined> {
	if (isCommandConfigValue(raw)) return runCommand(raw.slice(1));

	let resolved = "";
	for (const part of parseConfigTemplate(raw)) {
		if (part.type === "literal") {
			resolved += part.value;
			continue;
		}
		const value = await lookupEnv(ctx, part.name);
		if (value === undefined) return undefined;
		resolved += value;
	}
	return resolved;
}

/** Resolve every header value, dropping headers whose reference cannot resolve. */
export async function resolveConfigValueHeaders(
	headers: Record<string, string> | undefined,
	ctx: ConfigValueContext,
): Promise<Record<string, string> | undefined> {
	if (!headers) return undefined;

	const resolved: Record<string, string> = {};
	for (const [name, raw] of Object.entries(headers)) {
		const value = await resolveConfigValue(raw, ctx);
		if (value !== undefined) resolved[name] = value;
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}
