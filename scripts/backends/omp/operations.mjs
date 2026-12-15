/**
 * OMP named-role and discovery operations.
 *
 * Every operation runs an OMP RPC process through the runner's `ctx.rpc`
 * (which supplies the binary, `cwd`, process group, abort handling and argv),
 * loading the pi-bridge extension (see ./omp-extension.mjs) with `-e`. The
 * extension command invokes OMP's native `task` tool with an exact agent name,
 * so role selection is deterministic and all native policy applies (spawn
 * policy, depth limits, settings reload, model roles, advisor, isolation
 * rules). Nothing here asks a model which role to call, and the caller's task
 * text is forwarded verbatim.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_SOURCE = fileURLToPath(new URL("./omp-extension.mjs", import.meta.url));
const ACTIVITY_SOURCE = fileURLToPath(new URL("../../activity.mjs", import.meta.url));
const COMMAND = "pi-bridge-omp";
const START_WATCHDOG_MS = 120_000;

export function ompStatePaths(stateDir) {
	const root = path.join(path.resolve(stateDir), "omp");
	return {
		root,
		sessions: path.join(root, "sessions"),
		extension: path.join(root, "pi-bridge-omp-extension.mjs"),
		plan: path.join(root, "pi-bridge-plan.md"),
	};
}

async function copyIfChanged(from, to) {
	const source = await fsp.readFile(from, "utf8");
	if (source !== (await readOptional(to))) await fsp.writeFile(to, source, "utf8");
}

/** Materialize the bridge extension inside the private state directory. */
export async function ensureBridgeExtension(stateDir) {
	const paths = ompStatePaths(stateDir);
	await fsp.mkdir(paths.root, { recursive: true });
	await fsp.mkdir(paths.sessions, { recursive: true });
	await copyIfChanged(EXTENSION_SOURCE, paths.extension);
	return paths;
}

function abortReason() {
	const reason = new Error("aborted");
	reason.name = "AbortError";
	return reason;
}

function throwIfAborted(signal) {
	if (signal?.aborted) throw signal.reason ?? abortReason();
}

/**
 * A waiter that can never match but rejects when the RPC session fails, so file
 * polling notices a dead OMP process instead of waiting out the watchdog.
 */
function sessionFailure(rpc) {
	let failure;
	const pending = rpc.waitFor(() => false).catch(error => {
		failure = error;
	});
	return {
		get error() {
			return failure;
		},
		async pause(ms) {
			await Promise.race([new Promise(resolve => setTimeout(resolve, ms)), pending]);
		},
	};
}

async function waitForFile(file, { signal, failure, timeoutMs, what }) {
	const startedAt = Date.now();
	for (;;) {
		throwIfAborted(signal);
		if (fs.existsSync(file)) return;
		if (failure.error) throw failure.error;
		if (timeoutMs !== undefined && Date.now() - startedAt > timeoutMs) {
			throw new Error(`timed out waiting for ${what}`);
		}
		await failure.pause(100);
	}
}

async function readOptional(file) {
	try {
		return await fsp.readFile(file, "utf8");
	} catch {
		return undefined;
	}
}

function requireTokenSession(token) {
	if (!token) return undefined;
	if (typeof token.sessionFile !== "string" || !token.sessionFile) {
		throw new Error("the recorded OMP conversation has no session file; start a new run instead of continuing");
	}
	if (!fs.existsSync(token.sessionFile)) {
		throw new Error(`the recorded OMP conversation no longer exists at ${token.sessionFile}`);
	}
	return token.sessionFile;
}

/** Full subagent text, preferring the artifact when the inline copy was truncated. */
async function fullText(single, fallback) {
	if (!single) return fallback;
	if (single.truncated && single.outputPath) {
		const artifact = await readOptional(single.outputPath);
		if (artifact !== undefined && artifact.trim()) return artifact;
	}
	const structured = single.structured?.data;
	if (structured !== undefined) {
		return typeof structured === "string" ? structured : JSON.stringify(structured, null, 2);
	}
	if (typeof single.output === "string" && single.output.trim()) return single.output;
	return fallback;
}

function failureMessage(response, role) {
	const single = response.single;
	const details = [single?.error, single?.aborted ? "the subagent was aborted" : null]
		.filter(Boolean)
		.join("; ");
	const output = typeof single?.output === "string" ? single.output.trim() : "";
	const head = response.error ?? `OMP named role "${role}" failed${details ? `: ${details}` : ""}`;
	return output ? `${head}\n\n${output.slice(0, 20_000)}` : head;
}

async function requireBridgeCommand(rpc) {
	const { commands } = await rpc.command("get_available_commands");
	if (!commands?.some(command => command.source === "extension" && command.name === COMMAND)) {
		throw new Error("The pi-bridge command did not load into OMP. Run /pi-bridge:setup for availability.");
	}
}

async function runBridgeRequest({ ctx, op, args, token }) {
	const paths = await ensureBridgeExtension(ctx.stateDir);
	const sessionFile = requireTokenSession(token);
	if (ctx.activityFile) await copyIfChanged(ACTIVITY_SOURCE, path.join(paths.root, "activity.mjs"));
	const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const requestPath = path.join(paths.root, `req-${nonce}.json`);
	const resultPath = `${requestPath}.res.json`;
	const argv = [
		"--mode",
		"rpc",
		"--no-ui",
		"--no-title",
		"--session-dir",
		paths.sessions,
		"-e",
		paths.extension,
		...(sessionFile ? ["--resume", sessionFile] : []),
	];
	try {
		return await ctx.rpc(argv, async rpc => {
			const failure = sessionFailure(rpc);
			await requireBridgeCommand(rpc);
			await fsp.writeFile(
				requestPath,
				JSON.stringify({ op, resultPath, planPath: paths.plan, ctx: { cwd: ctx.cwd }, activityFile: ctx.activityFile, ...args }),
				"utf8",
			);
			const acknowledged = (await rpc.command("prompt", { message: `/${COMMAND} ${requestPath}` })) ?? {};
			if (acknowledged.agentInvoked === true) {
				throw new Error("the pi-bridge command was not dispatched as an extension command");
			}
			await waitForFile(`${resultPath}.started`, {
				signal: ctx.signal,
				failure,
				timeoutMs: START_WATCHDOG_MS,
				what: "the pi-bridge extension to start",
			});
			await waitForFile(resultPath, { signal: ctx.signal, failure, what: "the pi-bridge result" });
			const raw = await readOptional(resultPath);
			if (raw === undefined) throw new Error("the pi-bridge extension wrote no result");
			let response;
			try {
				response = JSON.parse(raw);
			} catch {
				throw new Error(`the pi-bridge extension wrote malformed JSON:\n${raw.slice(0, 2_000)}`);
			}
			return response;
		});
	} finally {
		await fsp.rm(requestPath, { force: true }).catch(() => {});
		await fsp.rm(`${resultPath}.started`, { force: true }).catch(() => {});
		await fsp.rm(resultPath, { force: true }).catch(() => {});
	}
}

/** `list(ctx)`: native OMP task-agent discovery, no model involved. */
export async function listRoles(ctx) {
	const paths = await ensureBridgeExtension(ctx.stateDir);
	const argv = ["--mode", "rpc", "--no-session", "-e", paths.extension];
	const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	const requestPath = path.join(paths.root, `list-${nonce}.json`);
	const resultPath = `${requestPath}.res.json`;
	try {
		const value = await ctx.rpc(argv, async rpc => {
			const failure = sessionFailure(rpc);
			await requireBridgeCommand(rpc);
			await fsp.writeFile(
				requestPath,
				JSON.stringify({ op: "list", resultPath, ctx: { cwd: ctx.cwd } }),
				"utf8",
			);
			await rpc.command("prompt", { message: `/${COMMAND} ${requestPath}` });
			await waitForFile(`${resultPath}.started`, {
				signal: ctx.signal,
				failure,
				timeoutMs: START_WATCHDOG_MS,
				what: "the pi-bridge extension to start",
			});
			await waitForFile(resultPath, { signal: ctx.signal, failure, what: "the pi-bridge result" });
			const raw = await readOptional(resultPath);
			if (raw === undefined) throw new Error("the pi-bridge extension wrote no discovery result");
			let response;
			try {
				response = JSON.parse(raw);
			} catch {
				throw new Error(`the pi-bridge extension wrote malformed JSON:\n${raw.slice(0, 2_000)}`);
			}
			if (!response.ok) throw new Error(response.error ?? "OMP role discovery failed");
			return {
				roles: Array.isArray(response.roles) ? response.roles : [],
				...(typeof response.detail === "string" ? { detail: response.detail } : {}),
			};
		});
		return value;
	} finally {
		await fsp.rm(requestPath, { force: true }).catch(() => {});
		await fsp.rm(`${resultPath}.started`, { force: true }).catch(() => {});
		await fsp.rm(resultPath, { force: true }).catch(() => {});
	}
}

/** `run(ctx)` with a role: exact native task dispatch, then one continuation turn per resume. */
export async function runNamedRole(ctx, role, token) {
	if (token && token.kind !== "agent") {
		throw new Error(
			`cannot continue a ${token.kind === "generic" ? "generic OMP conversation" : "non-agent conversation"} with named role "${role}"`,
		);
	}
	if (token?.agentName && token.agentName !== role) {
		throw new Error(
			`continuation token belongs to named role "${token.agentName}", not "${role}"; start a fresh run instead`,
		);
	}
	if (token && token.readOnly !== true && ctx.readOnly) {
		throw new Error(
			`cannot continue subagent "${token.agentId}" read-only: it was spawned writable, and an existing OMP subagent's tool surface cannot be narrowed`,
		);
	}
	const args = token
		? { op: "continue", agentId: token.agentId, agentName: role, prompt: ctx.prompt, readOnly: ctx.readOnly }
		: { op: "run", role, prompt: ctx.prompt, readOnly: ctx.readOnly, solutionSpace: ctx.solutionSpace,
			model: ctx.model && (ctx.thinking ? `${ctx.model}:${ctx.thinking}` : ctx.model) };
	const response = await runBridgeRequest({ ctx, op: args.op, args, token });
	if (!response.ok) throw new Error(failureMessage(response, role));
	const text = await fullText(response.single, typeof response.text === "string" ? response.text : "");
	if (!text.trim()) {
		throw new Error(
			`OMP named role "${role}" produced no output${response.single?.exitCode ? ` (exit code ${response.single.exitCode})` : ""}`,
		);
	}
	const resumeToken =
		response.agentId && response.sessionFile
			? {
					kind: "agent",
					agentId: response.agentId,
					agentName: response.agentName ?? role,
					sessionFile: response.sessionFile,
					readOnly: ctx.readOnly === true,
				}
			: undefined;
	return { text, ...(resumeToken ? { resumeToken } : {}) };
}
