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

// OMP sends the parent tool call ID on lifecycle frames and only the child's
// registry ID on raw events. A resumed turn already knows that registry ID.
async function watchActivity(events, { activityFile, agentId }, toolCallId) {
	const { recordActivity } = await import("./activity.mjs");
	const offLifecycle = toolCallId && events.on("task:subagent:lifecycle", frame => {
		if (frame.status === "started" && frame.parentToolCallId === toolCallId) agentId = frame.id;
	});
	const offEvent = events.on("task:subagent:event", ({ id, event }) => {
		if (agentId && id === agentId) recordActivity(activityFile, event);
	});
	return () => {
		offEvent();
		offLifecycle?.();
	};
}

/** Claim this job's delivery so completion cannot start another turn on the parent. */
export async function taskResult(session, result, role, registry) {
	const single = result?.details?.results?.[0];
	const jobId = result?.details?.async?.jobId;
	if (single) return single;
	if (!jobId) {
		const reason = result?.content?.find(part => part.type === "text")?.text;
		throw new Error(reason || `pi-bridge: OMP returned no result for ${role}`);
	}
	const manager = session.asyncJobManager;
	const job = manager?.getJob(jobId);
	if (!job?.promise || !job.agentId) throw new Error(`pi-bridge: OMP task ${jobId} is unavailable`);
	manager.acknowledgeDeliveries([jobId]);
	await job.promise;
	manager.consumeJobResults([jobId]);
	if (job.status !== "completed") {
		throw new Error(`OMP task ${jobId} ${job.status}: ${job.errorText || job.resultText || role}`);
	}
	// The job id can have a collision suffix. Only the agent id identifies the
	// persisted child. Its artifact contains the full answer without delivery hints.
	const outputPath = registry.get(job.agentId)?.history?.outputPath;
	return {
		id: job.agentId, agent: role, exitCode: 0, structuredOutput: job.structured,
		output: job.resultText, outputPath, truncated: Boolean(outputPath && job.structured?.data === undefined),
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
	let previousPlan;
	try {
		if (request.readOnly) previousPlan = engageReadOnly(session, request.planPath);
		const tool = session.getToolByName("task");
		if (!tool) throw new Error("pi-bridge: the native `task` tool is unavailable in this OMP session");
		const result = await tool.execute(
			modules.toolCallId,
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
		const registry = AgentRegistry.global();
		const single = await taskResult(session, result, request.role, registry);
		const summary = result?.content?.find?.(part => part?.type === "text")?.text;
		const child = registry.get(single.id ?? "");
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
		...(modules.eventBus ? { eventBus: modules.eventBus } : {}),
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
	const overrides = modules.cfgTaskAgentModelOverrides?.get(session.settings) ?? {};
	function roleModels(agent) {
		const settingsOverride = Object.hasOwn(overrides, agent.name) ? overrides[agent.name] : undefined;
		if (modules.resolveEffectiveAgentModelSelection) {
			const { source, patterns } = modules.resolveEffectiveAgentModelSelection({
				settingsOverride, agentModel: agent.model, settings: session.settings,
			});
			return source ? patterns : [];
		}
		const model = settingsOverride ?? agent.model;
		return Array.isArray(model) ? model : model ? [model] : [];
	}
	const roles = discovery.agents.map(agent => ({
		name: agent.name,
		description: agent.description,
		source: agent.source,
		filePath: agent.filePath,
		models: roleModels(agent),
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
			let stopActivity;
			const response = { ok: false };
			try {
				request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
				resultPath = request.resultPath || `${requestPath}.res.json`;
				fs.writeFileSync(`${resultPath}.started`, "");
				const { AgentRegistry } = await import("@oh-my-pi/pi-coding-agent");
				const modules = { AgentRegistry };
				if (request.op === "run") modules.toolCallId = `pi-bridge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
				if (request.activityFile) {
					modules.eventBus = api.events;
					stopActivity = await watchActivity(api.events, request, modules.toolCallId);
				}
				if (request.op === "list") {
					modules.discoverAgents = (await import("@oh-my-pi/pi-coding-agent/task")).discoverAgents;
					try {
						const settings = await import("@oh-my-pi/pi-coding-agent/task/settings");
						modules.cfgTaskDisabledAgents = settings.cfgTaskDisabledAgents;
						modules.cfgTaskAgentModelOverrides = settings.cfgTaskAgentModelOverrides;
					} catch {
						modules.cfgTaskDisabledAgents = undefined;
					}
					try {
						const resolver = await import("@oh-my-pi/pi-coding-agent/config/model-resolver");
						modules.resolveEffectiveAgentModelSelection = resolver.resolveEffectiveAgentModelSelection;
					} catch {
						// Older bundles expose only the configured selectors.
					}
					Object.assign(response, await listRoles(request.ctx ?? {}, request, modules));
					response.ok = true;
				} else if (request.op === "run") {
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
				stopActivity?.();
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
