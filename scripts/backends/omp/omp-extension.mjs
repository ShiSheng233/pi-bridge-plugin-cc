import * as fs from "node:fs";

/**
 * pi-bridge OMP bridge extension.
 *
 * Loaded inside `omp --mode rpc` with `-e <private copy>`; the adapter in
 * `scripts/backends/omp.mjs` copies this file into its state directory and
 * talks to it through one slash command, `/pi-bridge-omp`.
 *
 * The bridge is deliberately deterministic: the host writes a JSON request
 * file, the command handler invokes the NATIVE `task` tool (or the native
 * follow-up-turn API) with an exact agent name, and writes a JSON result file.
 * No model ever chooses a role or re-derives task parameters, so role routing,
 * spawn policy, settings, model roles and advisor wiring stay OMP-native.
 *
 * Every import of OMP internals is a literal-specifier dynamic import: the OMP
 * legacy loader rewrites literal specifiers inside extensions, and these
 * bundled modules are what a compiled omp exposes.
 */

const COMMAND = "pi-bridge-omp";

function errorText(error) {
	if (error instanceof Error) return error.stack || error.message;
	return String(error);
}

function writeAtomic(file, value) {
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
	fs.renameSync(tmp, file);
}

function pickSingle(single) {
	if (!single || typeof single !== "object") return null;
	return {
		id: single.id ?? null,
		agent: single.agent ?? null,
		agentSource: single.agentSource ?? null,
		exitCode: single.exitCode ?? null,
		error: single.error ?? null,
		aborted: single.aborted === true,
		output: typeof single.output === "string" ? single.output : null,
		truncated: single.truncated === true,
		outputPath: single.outputPath ?? null,
		modelRole: single.modelRole ?? null,
		resolvedModel: single.resolvedModel ?? null,
		structured: single.structuredOutput ?? null,
	};
}

function resultText(single, content) {
	const structured = single?.structuredOutput?.data;
	if (structured !== undefined) {
		return typeof structured === "string" ? structured : JSON.stringify(structured, null, 2);
	}
	if (typeof single?.output === "string" && single.output.trim()) return single.output;
	const text = content?.find?.(part => part?.type === "text")?.text;
	return typeof text === "string" ? text : "";
}

function mainSession(AgentRegistry) {
	const refs = AgentRegistry.global().list();
	const ref = refs.find(candidate => candidate.kind === "main" && candidate.session) ?? refs.find(c => c.session);
	if (!ref?.session) throw new Error("pi-bridge: no live OMP session is available");
	return ref.session;
}

/** Force synchronous `task` execution for the duration of one dispatch. */
function forceSyncTask(session, cfgAsyncEnabled) {
	const hadOverride = session.settings.hasRuntimeOverride?.(cfgAsyncEnabled) === true;
	const previous = hadOverride ? session.settings.rawValue(cfgAsyncEnabled) : undefined;
	session.settings.writeValue(cfgAsyncEnabled, false, "override");
	return () => {
		try {
			if (hadOverride) session.settings.writeValue(cfgAsyncEnabled, previous, "override");
			else session.settings.clearOverrideValue(cfgAsyncEnabled);
		} catch {
			// Best effort: the process is short-lived and owned by the adapter.
		}
	};
}

/** Read-only named dispatch is bounded by native plan mode, and fails closed. */
function engageReadOnly(session, planPath) {
	if (typeof session.setPlanModeState !== "function" || typeof session.getPlanModeState !== "function") {
		throw new Error(
			"pi-bridge: this OMP build has no native plan-mode control, so a named role cannot be bounded to read-only work. Refusing to run it writable.",
		);
	}
	const previous = session.getPlanModeState();
	session.setPlanModeState({ enabled: true, planFilePath: planPath });
	if (session.getPlanModeState()?.enabled !== true) {
		session.setPlanModeState(previous);
		throw new Error("pi-bridge: native plan mode did not engage; refusing a named read-only dispatch.");
	}
	return previous;
}

async function runNamed(session, request, modules) {
	const { AgentRegistry } = modules;
	const restoreSync = modules.cfgAsyncEnabled ? forceSyncTask(session, modules.cfgAsyncEnabled) : undefined;
	let previousPlan;
	try {
		if (request.readOnly) previousPlan = engageReadOnly(session, request.planPath);
		const tool = session.getToolByName("task");
		if (!tool) throw new Error("pi-bridge: the native `task` tool is unavailable in this OMP session");
		const result = await tool.execute(
			`pi-bridge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
			{
				agent: request.role,
				task: request.prompt,
				...(request.model ? { model: request.model } : {}),
				solutionSpace: request.solutionSpace ?? "open-ended task; the deliverable and its shape are open",
			},
			undefined,
			undefined,
			{ settings: session.settings, toolNames: session.getActiveToolNames() },
		);
		const single = result?.details?.results?.[0];
		const summary = result?.content?.find?.(part => part?.type === "text")?.text;
		if (!single) {
			throw new Error(
				`pi-bridge: native task dispatch returned no subagent result (it likely ran asynchronously).\n\n${summary ?? ""}`,
			);
		}
		const child = modules.AgentRegistry.global().get(single.id ?? "");
		const agentTools = child?.session?.getActiveToolNames?.() ?? null;
		return {
			single,
			text: resultText(single, result?.content),
			summary: typeof summary === "string" ? summary : "",
			agentId: single.id ?? null,
			agentName: single.agent ?? request.role,
			agentTools,
			sessionFile: session.sessionManager?.getSessionFile?.() ?? null,
		};
	} finally {
		restoreSync?.();
		if (request.readOnly) session.setPlanModeState?.(previousPlan);
	}
}

async function continueNamed(session, request, modules) {
	const { AgentRegistry, AgentLifecycleManager, discoverAgents, runSubagentFollowUpTurn, SessionManager } = modules;
	if (!AgentLifecycleManager) {
		throw new Error("pi-bridge: this OMP build does not expose native subagent lifecycle control; continuation is unavailable.");
	}
	await session.hydratePersistedSubagents?.();
	const ref = AgentRegistry.global().get(request.agentId);
	if (!ref) {
		throw new Error(
			`pi-bridge: subagent "${request.agentId}" is not registered in this session, so it cannot be continued. Start a new role run instead.`,
		);
	}
	let init;
	if (SessionManager?.peekSessionInit && ref.sessionFile) {
		try {
			init = (await SessionManager.peekSessionInit(ref.sessionFile))?.init;
		} catch {
			init = undefined;
		}
	}
	if (request.readOnly && init?.readOnly !== true) {
		throw new Error(
			`pi-bridge: subagent "${request.agentId}" was not spawned read-only; refusing to continue it with read-only semantics.`,
		);
	}
	await AgentLifecycleManager.global().ensureLive(request.agentId);
	const cwd = session.cwd ?? session.sessionManager?.getCwd?.() ?? request.ctx?.cwd;
	const discovery = await discoverAgents(cwd, undefined, session.effectiveExtensionRoots);
	const agents = [...discovery.agents, ...(session.getSessionAgents?.() ?? [])];
	const agentName = request.agentName ?? init?.agent ?? ref.displayName;
	const agent =
		agents.find(candidate => candidate.name === agentName) ??
		agents.find(candidate => candidate.name === init?.agent) ?? {
			name: agentName,
			description: "",
			systemPrompt: init?.systemPrompt ?? "",
			tools: init?.tools,
		};
	const result = await runSubagentFollowUpTurn({
		id: request.agentId,
		agent,
		message: request.prompt,
		...(init?.outputSchema !== undefined ? { outputSchema: init.outputSchema } : {}),
		...(init?.outputSchemaMode !== undefined ? { outputSchemaMode: init.outputSchemaMode } : {}),
	});
	return {
		single: result,
		text: resultText(result, undefined),
		summary: "",
		agentId: request.agentId,
		agentName,
		agentTools: AgentRegistry.global().get(request.agentId)?.session?.getActiveToolNames?.() ?? null,
		sessionFile: session.sessionManager?.getSessionFile?.() ?? ref.sessionFile ?? null,
	};
}

async function listRoles(ctx, request, modules) {
	const session = mainSession(modules.AgentRegistry);
	const discovery = await modules.discoverAgents(ctx.cwd, undefined, session.effectiveExtensionRoots);
	let disabled = [];
	if (modules.cfgTaskDisabledAgents) {
		try {
			disabled = [...modules.cfgTaskDisabledAgents.get(session.settings)];
		} catch {
			disabled = [];
		}
	}
	const roles = discovery.agents.map(agent => ({
		name: agent.name,
		description: agent.description,
		source: agent.source,
		filePath: agent.filePath,
		...(agent.tools ? { tools: [...agent.tools] } : {}),
		...(disabled.includes(agent.name) ? { disabled: true } : {}),
	}));
	const detail = [
		`OMP native task-agent discovery: ${roles.length} role(s).`,
		discovery.projectAgentsDir ? `project agents: ${discovery.projectAgentsDir}` : "no project .omp/agents directory",
		`searched: ${discovery.searchedDirs.join(", ") || "none"}`,
		disabled.length > 0 ? `disabled by task.disabledAgents: ${disabled.join(", ")}` : null,
	]
		.filter(Boolean)
		.join("\n");
	return { roles, detail };
}

export default function pi(api) {
	api.registerCommand(COMMAND, {
		description: "Internal pi-bridge dispatch bridge",
		handler: async rawArgs => {
			const requestPath = String(rawArgs ?? "").trim();
			let request = {};
			let resultPath;
			const response = { ok: false };
			try {
				request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
				resultPath = request.resultPath || `${requestPath}.res.json`;
				fs.writeFileSync(`${resultPath}.started`, "");
				const { AgentRegistry } = await import("@oh-my-pi/pi-coding-agent");
				const modules = { AgentRegistry };
				if (request.op === "list") {
					modules.discoverAgents = (await import("@oh-my-pi/pi-coding-agent/task")).discoverAgents;
					try {
						modules.cfgTaskDisabledAgents = (await import("@oh-my-pi/pi-coding-agent/task/settings"))
							.cfgTaskDisabledAgents;
					} catch {
						modules.cfgTaskDisabledAgents = undefined;
					}
					Object.assign(response, await listRoles(request.ctx ?? {}, request, modules));
					response.ok = true;
				} else if (request.op === "run") {
					modules.cfgAsyncEnabled = (await import("@oh-my-pi/pi-coding-agent/tools/settings")).cfgAsyncEnabled;
					const session = mainSession(AgentRegistry);
					// The root session is what a later invocation resumes; a session that only
					// ran a bridge command never prompted the agent, so materialize its file now.
					await session.sessionManager?.ensureOnDisk?.();
					const run = await runNamed(session, request, modules);
					response.ok = true;
					Object.assign(response, {
						agentId: run.agentId,
						agentName: run.agentName,
						agentTools: run.agentTools,
						sessionFile: run.sessionFile,
						text: run.text,
						summary: run.summary,
						single: pickSingle(run.single),
					});
				} else if (request.op === "continue") {
					const executor = await import("@oh-my-pi/pi-coding-agent/task/executor");
					const registry = await import("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle");
					modules.AgentLifecycleManager = registry.AgentLifecycleManager;
					modules.discoverAgents = (await import("@oh-my-pi/pi-coding-agent/task")).discoverAgents;
					modules.runSubagentFollowUpTurn = executor.runSubagentFollowUpTurn;
					modules.SessionManager = (await import("@oh-my-pi/pi-coding-agent")).SessionManager;
					const session = mainSession(AgentRegistry);
					const run = await continueNamed(session, request, modules);
					response.ok = true;
					Object.assign(response, {
						agentId: run.agentId,
						agentName: run.agentName,
						agentTools: run.agentTools,
						sessionFile: run.sessionFile,
						text: run.text,
						summary: run.summary,
						single: pickSingle(run.single),
					});
				} else {
					throw new Error(`pi-bridge: unknown bridge op "${request.op}"`);
				}
			} catch (error) {
				response.error = errorText(error);
			} finally {
				if (!resultPath) resultPath = `${requestPath}.res.json`;
				try {
					writeAtomic(resultPath, response);
				} catch {
					// The adapter's watchdog reports a missing result.
				}
			}
		},
	});
}
