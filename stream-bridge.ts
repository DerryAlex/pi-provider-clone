/**
 * Identity remapping for cloned providers.
 *
 * A clone delegates to the source provider's API implementation, so the
 * source implementation sees source-scoped models and emits assistant messages
 * tagged with the source provider id. Everything that crosses the clone
 * boundary is rewritten so callers, sessions, and the UI only ever see the
 * clone's provider id.
 */
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
	type Provider,
} from "@earendil-works/pi-ai";

export type ProviderStreamContext = Parameters<Provider["stream"]>[1];

export function toSourceModel<TApi extends Api>(model: Model<TApi>, sourceId: string): Model<TApi> {
	return { ...model, provider: sourceId };
}

export function toSourceContext(
	context: ProviderStreamContext,
	sourceId: string,
	targetId: string,
): ProviderStreamContext {
	return {
		...context,
		messages: context.messages.map((message) =>
			message.role === "assistant" && message.provider === targetId
				? { ...message, provider: sourceId }
				: message,
		),
	};
}

export function toTargetMessage(
	message: AssistantMessage,
	sourceId: string,
	targetId: string,
): AssistantMessage {
	return message.provider === sourceId ? { ...message, provider: targetId } : message;
}

function assertNever(value: never): never {
	throw new Error(`Unsupported assistant message event: ${JSON.stringify(value)}`);
}

function eventMessage(event: AssistantMessageEvent): AssistantMessage {
	switch (event.type) {
		case "start":
		case "text_start":
		case "text_delta":
		case "text_end":
		case "thinking_start":
		case "thinking_delta":
		case "thinking_end":
		case "toolcall_start":
		case "toolcall_delta":
		case "toolcall_end":
			return event.partial;
		case "done":
			return event.message;
		case "error":
			return event.error;
		default:
			return assertNever(event);
	}
}

export function mapAssistantMessageEvent(
	event: AssistantMessageEvent,
	sourceId: string,
	targetId: string,
): AssistantMessageEvent {
	switch (event.type) {
		case "start":
		case "text_start":
		case "text_delta":
		case "text_end":
		case "thinking_start":
		case "thinking_delta":
		case "thinking_end":
		case "toolcall_start":
		case "toolcall_delta":
		case "toolcall_end":
			return { ...event, partial: toTargetMessage(event.partial, sourceId, targetId) };
		case "done":
			return { ...event, message: toTargetMessage(event.message, sourceId, targetId) };
		case "error":
			return { ...event, error: toTargetMessage(event.error, sourceId, targetId) };
		default:
			return assertNever(event);
	}
}

function isAbortError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.name === "AbortError") return true;
	return (error as Error & { code?: unknown }).code === "ABORT_ERR";
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createBridgeErrorMessage(
	model: Model<Api>,
	targetId: string,
	latestMessage: AssistantMessage | undefined,
	error: unknown,
	signal: AbortSignal | undefined,
): AssistantMessage {
	const aborted = signal?.aborted === true || isAbortError(error);
	const prefix = aborted ? "Cloned provider request aborted" : "Cloned provider request failed";

	return {
		...(latestMessage ?? {
			role: "assistant" as const,
			content: [],
			api: model.api,
			model: model.id,
			usage: emptyUsage(),
			timestamp: Date.now(),
		}),
		provider: targetId,
		stopReason: aborted ? "aborted" : "error",
		errorMessage: `${prefix}: ${describeError(error)}`,
	};
}

export interface BridgeStreamOptions {
	sourceId: string;
	targetId: string;
	/** Clone-scoped model, used to shape the synthetic error message. */
	targetModel: Model<Api>;
	signal: AbortSignal | undefined;
}

/**
 * Wrap a source stream so only clone-scoped events reach the caller.
 * Guarantees exactly one terminal `done`/`error` event.
 */
export function bridgeStream(
	createInnerStream: () => AsyncIterable<AssistantMessageEvent>,
	options: BridgeStreamOptions,
): AssistantMessageEventStream {
	const outer = createAssistantMessageEventStream();

	void (async () => {
		let latestMessage: AssistantMessage | undefined;
		let terminated = false;

		try {
			for await (const sourceEvent of createInnerStream()) {
				const targetEvent = mapAssistantMessageEvent(
					sourceEvent,
					options.sourceId,
					options.targetId,
				);
				latestMessage = eventMessage(targetEvent);
				outer.push(targetEvent);

				if (targetEvent.type === "done" || targetEvent.type === "error") {
					terminated = true;
					break;
				}
			}

			if (!terminated) throw new Error("source stream ended without a done or error event");
		} catch (error) {
			if (!terminated) {
				const message = createBridgeErrorMessage(
					options.targetModel,
					options.targetId,
					latestMessage,
					error,
					options.signal,
				);
				outer.push({
					type: "error",
					reason: message.stopReason === "aborted" ? "aborted" : "error",
					error: message,
				});
			}
		} finally {
			outer.end();
		}
	})();

	return outer;
}
