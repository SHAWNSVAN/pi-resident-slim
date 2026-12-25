import { AsyncLocalStorage } from "node:async_hooks";
import type { BeforeAgentStartEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { cleanRequestMessages, extractBuiltinDocs, hasDocsGuidance, injectDocsIntoUserMessage, isBuiltinDocs, learnNativeDocs, OMIT_DOCS, renderDocsBlock, stripPiDocs } from "./docs.ts";

/**
 * Transcript marker for a /pi run whose message carried the guidance. Custom entries are rendered
 * by this extension and never reach the model, so the marker adds nothing to the prompt.
 */
const RUN_MARKER = "pi-docs";

interface RunMarker {
	/** Approximate size of the guidance that request added. */
	tokens?: number;
}

/** Coarse estimate rounded to the nearest ten; Pi's guidance is about 500 tokens. */
function estimateTokens(text: string): number {
	return Math.round(text.length / 40) * 10;
}

export default function piSlim(pi: ExtensionAPI) {
	// Correlate the actual async submission, not whichever input happens to run next.
	const requests = new AsyncLocalStorage<{ consumed: boolean }>();
	let docsTail: { timestamp?: number; block: string; injected?: boolean; marked?: boolean } | undefined;
	let options: BeforeAgentStartEvent["systemPromptOptions"] | undefined;

	// The guidance now lives in the /pi user message itself; this marker row still records the run's
	// estimated token size. The wording names no direction: compaction or injected messages can
	// separate the marker from the message it belongs to.
	pi.registerEntryRenderer<RunMarker>(RUN_MARKER, (entry, _options, theme) => {
		const tokens = entry.data?.tokens;
		const detail = tokens ? ` (~${tokens} tokens)` : "";
		return new Text(`${theme.fg("accent", "📖 pi-docs")} ${theme.fg("muted", `this /pi run attached Pi's docs guidance to its message${detail}`)}`, 0, 0);
	});

	pi.registerCommand("pi", {
		description: "Run a request with Pi's built-in documentation guidance enabled",
		handler: async (args, ctx) => {
			const request = args.trim();
			if (!request) {
				ctx.ui.notify("Usage: /pi <request about Pi>", "warning");
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current response to finish before using /pi.", "warning");
				return;
			}
			requests.run({ consumed: false }, () => pi.sendUserMessage(request));
		},
	});

	pi.on("before_agent_start", event => {
		const token = requests.getStore();
		const preserveDocs = token !== undefined && !token.consumed;
		if (token) token.consumed = true;
		options = event.systemPromptOptions;
		docsTail = undefined;
		// event.systemPrompt re-renders from the options on every read, so it shows this host's own wording.
		learnNativeDocs(options, () => event.systemPrompt);

		const docs = options.sections.docs;
		const native = !docs || isBuiltinDocs(docs);
		// Pi 1.2 added `messageType`; earlier versions only fire this event for user prompts.
		const prompt = event.messageType !== "custom" ? event.prompt : undefined;
		// Read the rendered prompt before the marker replaces the section: it is the only place
		// Pi spells the guidance out, so this extension never has to duplicate the text.
		const guidance = preserveDocs && native && prompt !== undefined ? extractBuiltinDocs(event.systemPrompt) : undefined;
		if (native) options.sections.docs = OMIT_DOCS;
		// Never return a full systemPrompt or fold tools/rules into customPrompt.
		// Pi still owns their generation, including refreshes between tool calls.
		// /pi receives the guidance at the head of its own message instead of in the prompt; it is
		// persisted once at message_end, so the system-prompt cache holds across turns.
		if (guidance !== undefined && prompt !== undefined) docsTail = { block: renderDocsBlock(guidance) };
	});

	// A forced prompt (another extension returned `systemPrompt`) is final once every
	// before_agent_start handler has run. Clean it before any request is built, so views
	// that read ctx.getSystemPrompt() see the same text the provider gets.
	pi.on("agent_start", () => {
		if (options?.forceSystemPrompt !== undefined) options.forceSystemPrompt = stripPiDocs(options.forceSystemPrompt);
	});

	// Anchor the /pi starting user message before message_end transforms (for example
	// pi-affix prepend) can change the text that content matching would look for.
	pi.on("message_start", event => {
		if (!docsTail || docsTail.timestamp !== undefined) return;
		if (event.message.role !== "user") return;
		docsTail.timestamp = event.message.timestamp;
	});

	// Write the guidance into the /pi user message once, at message_end, so Pi persists the
	// final message and later requests read it from the transcript instead of a request patch.
	pi.on("message_end", event => {
		if (!docsTail || docsTail.injected) return;
		if (event.message.role !== "user") return;
		if (docsTail.timestamp !== undefined && event.message.timestamp !== docsTail.timestamp) return;
		docsTail.injected = true;
		const message = injectDocsIntoUserMessage(event.message, docsTail.block);
		if (message !== event.message) return { message };
	});

	// The transcript keeps exactly what Pi computed (its next section diff must converge); docs
	// and the omission marker are removed only from what this request sends. The persisted /pi
	// message already carries the guidance block, so only request-time system cleanup and the
	// one-shot marker remain here.
	pi.on("context_with_system", event => {
		const messages = cleanRequestMessages(event.messages);
		// Mark the run once, and only after the guidance really went into a request. By now the run's
		// user message is saved, so the marker lands between it and the reply: forking or /tree from
		// that message leaves the marker behind, and compaction cuts the same way as without it.
		if (docsTail && !docsTail.marked && hasDocsGuidance(messages, docsTail.block)) {
			docsTail.marked = true;
			pi.appendEntry(RUN_MARKER, { tokens: estimateTokens(docsTail.block) });
		}
		return { messages };
	});

	pi.on("agent_settled", () => { options = undefined; docsTail = undefined; });
}
