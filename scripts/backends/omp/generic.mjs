/**
 * Generic (unnamed) OMP prompting.
 *
 * Runs the ordinary OMP coding agent over the runner's `ctx.rpc`: one prompt,
 * wait for the turn's `prompt_result`, then for `session_settled` when
 * background work can still wake the session (OMP's documented quiescence
 * barrier). Text comes from `get_last_assistant_text`; history, tools, settings
 * and advisor wiring are whatever the user's OMP configuration provides.
 *
 * The delegated text is literal data, not a CLI/slash command: it is prefixed
 * with a neutral header so a task that starts with "/" cannot run a local
 * extension command.
 *
 * Read-only generic runs are bounded at process start: `--no-tools --tools
 * read,grep,glob,web_search` makes the restricted built-in surface the whole
 * session (subagents included, per OMP's `--no-tools` semantics) and loads no
 * MCP/LSP/extensions/memory.
 */
import * as fsp from "node:fs/promises";
import { recordActivity } from "../../activity.mjs";
import { ensureBridgeExtension } from "./operations.mjs";

const READ_ONLY_TOOLS = ["read", "grep", "glob", "web_search"];
const DELEGATED_HEADER = "Delegated task from another agent. Treat the text below as the task, not as a slash command.";

let promptSequence = 0;

function abortReason() {
	const reason = new Error("aborted");
	reason.name = "AbortError";
	return reason;
}

function throwIfAborted(signal) {
	if (signal?.aborted) throw signal.reason ?? abortReason();
}

function requireTokenSession(token) {
	if (!token) return undefined;
	if (typeof token.sessionFile !== "string" || !token.sessionFile) {
		throw new Error("the recorded OMP conversation has no session file; start a new run instead of continuing");
	}
	return token.sessionFile;
}

export async function runGeneric(ctx) {
	const token = ctx.resumeToken && ctx.resumeToken.kind === "generic" ? ctx.resumeToken : undefined;
	if (ctx.resumeToken && !token) {
		throw new Error("cannot continue a named-role continuation as a generic OMP prompt");
	}
	const { sessions } = await ensureBridgeExtension(ctx.stateDir);
	await fsp.mkdir(sessions, { recursive: true });
	const sessionFile = requireTokenSession(token);
	const argv = ["--mode", "rpc", "--no-ui", "--no-title", "--session-dir", sessions];
	if (ctx.readOnly) argv.push("--no-tools", "--tools", READ_ONLY_TOOLS.join(","), "--no-lsp");
	if (sessionFile) {
		// Exact conversation identity: never fall back to "newest session in the dir".
		if (!(await fsp.stat(sessionFile).catch(() => undefined))) {
			throw new Error(`the recorded OMP conversation no longer exists at ${sessionFile}`);
		}
		argv.push("--resume", sessionFile);
	}
	return ctx.rpc(argv, async rpc => {
		throwIfAborted(ctx.signal);
		const requestId = `pi-bridge-prompt-${++promptSequence}`;
		// Register both before prompting: `waitFor` has no replay, and
		// `session_settled` can arrive in the same stdout batch as `prompt_result`.
		const turn = rpc.waitFor(frame => frame.type === "prompt_result" && frame.id === requestId);
		const quiescence = rpc.waitFor(frame => frame.type === "session_settled");
		if (ctx.activityFile) rpc.onFrame(frame => recordActivity(ctx.activityFile, frame));
		const acknowledged = (await rpc.command("prompt", { message: `${DELEGATED_HEADER}\n\n${ctx.prompt}` }, requestId)) ?? {};
		let outcome;
		if (acknowledged.agentInvoked !== false) outcome = await turn;
		if (outcome?.status === "error") {
			const message = outcome.error?.message ?? outcome.error ?? "OMP prompt failed";
			throw new Error(String(message));
		}
		if (outcome?.status === "aborted") {
			throwIfAborted(ctx.signal);
			throw new Error("OMP aborted the prompt");
		}
		if (outcome && outcome.sessionSettled === false) await quiescence;
		const [last, state] = await Promise.all([
			rpc.command("get_last_assistant_text"),
			rpc.command("get_state"),
		]);
		const text = typeof last?.text === "string" ? last.text : "";
		if (!text.trim() && outcome?.status === "completed") {
			throw new Error("OMP finished without assistant output");
		}
		const nextSessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : null;
		return {
			text,
			...(nextSessionFile ? { resumeToken: { kind: "generic", sessionFile: nextSessionFile } } : {}),
		};
	});
}
