/**
 * pi-bridge OMP backend adapter.
 *
 * Generic runs drive a normal OMP coding-agent session over the runner's
 * `ctx.rpc` (binary, cwd, argv passthrough, process group and abort handling are
 * the runner's). Named runs (`ctx.role` set) are NOT delegated through a second
 * model: the adapter starts OMP with the bridge extension
 * (./omp/omp-extension.mjs) and the extension invokes OMP's native `task` tool
 * with the exact agent name, then continues a prior subagent through OMP's
 * native follow-up-turn API. That keeps spawn policy, settings reloads, model
 * roles, advisor wiring, tool approvals and per-agent limits native, and makes
 * role selection deterministic.
 *
 * The adapter passes backend arguments through `ctx.rpc(argv, callback)`:
 * `--mode rpc`, `-e <bridge extension>`, `--session-dir <stateDir>/omp/sessions`,
 * `--resume <recorded session>`, and the read-only `--no-tools --tools ...`
 * bound. Continuations require the recorded session file; there is no
 * "newest session in the directory" fallback.
 *
 * Read-only guarantees:
 * - generic: the process runs with `--no-tools --tools read,grep,glob,web_search`
 *   and `--no-lsp`, so the restricted built-in surface is the entire session.
 * - named: the bridge engages OMP's native plan mode around the dispatch; plan
 *   mode replaces every agent's tool set with read/grep/glob/web_search (plus
 *   ast_grep when configured), so a custom role cannot widen it. If the OMP
 *   build does not expose native plan-mode control, the run fails closed with
 *   an explicit unsupported error instead of running writable.
 * - continuation: an existing subagent's tool surface cannot be narrowed, so a
 *   read-only request for a writable token is refused. Read-only tokens keep
 *   their original read-only surface (verified from the child's persisted
 *   session_init).
 */
import { listRoles, runNamedRole } from "./omp/operations.mjs";
import { runGeneric } from "./omp/generic.mjs";

function normalizeContext(ctx) {
	if (!ctx || typeof ctx !== "object") throw new TypeError("omp backend: ctx is required");
	if (typeof ctx.cwd !== "string" || !ctx.cwd) throw new TypeError("omp backend: ctx.cwd is required");
	if (typeof ctx.stateDir !== "string" || !ctx.stateDir) throw new TypeError("omp backend: ctx.stateDir is required");
	if (typeof ctx.prompt !== "string") throw new TypeError("omp backend: ctx.prompt must be a string");
}

function roleName(ctx) {
	if (typeof ctx.role !== "string") return undefined;
	const role = ctx.role.trim();
	return role ? role : undefined;
}

/** @returns {Promise<{text: string, resumeToken?: object}>} */
export async function run(ctx) {
	normalizeContext(ctx);
	if (!ctx.prompt.trim()) throw new TypeError("omp backend: ctx.prompt must be non-empty");
	const role = roleName(ctx);
	if (role) return runNamedRole(ctx, role, ctx.resumeToken ?? undefined);
	return runGeneric(ctx);
}

/** @returns {Promise<{roles: Array<{name: string, description: string, source?: string, models: string[]}>, detail?: string}>} */
export async function list(ctx) {
	if (!ctx || typeof ctx !== "object") throw new TypeError("omp backend: ctx is required");
	if (typeof ctx.cwd !== "string" || !ctx.cwd) throw new TypeError("omp backend: ctx.cwd is required");
	if (typeof ctx.stateDir !== "string" || !ctx.stateDir) throw new TypeError("omp backend: ctx.stateDir is required");
	return listRoles(ctx);
}
