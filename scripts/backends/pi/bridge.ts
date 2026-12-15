// pi-bridge extension for Pi.
//
// Loaded per invocation by scripts/backends/pi.mjs with `pi -e <this file>`.
// It exposes one extension command, `/pi-bridge`, that the adapter invokes
// through a `prompt` RPC frame. Each invocation carries a private bridge
// directory; the extension writes one reply file and the adapter reads it.
//
// Named runs use the package's persisted async jobs so a later companion
// invocation can resume the exact specialist conversation.
//   - in-process RPC: subagents:rpc:v1:{ready,request} + reply events (ping/spawn/resume/stop)
//   - slash executor surface: subagent:slash:{request,response} (agent catalog with capabilities)
//   - capability ceiling registry: Symbol.for("pi-subagents.capability-ceiling.v1")
//
// If pi-subagents is absent, `list` reports no roles and named runs fail closed.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { recordActivity } from "../../activity.mjs";

const RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
const RPC_REPLY_PREFIX = "subagents:rpc:v1:reply:";
const SLASH_REQUEST_EVENT = "subagent:slash:request";
const SLASH_RESPONSE_EVENT = "subagent:slash:response";
const ASYNC_COMPLETE_EVENT = "subagent:async-complete";
const CEILING_REGISTRY_KEY = "pi-subagents.capability-ceiling.v1";
const READONLY_TOOLS = ["read", "grep", "find", "ls"];
const READONLY_TOOL_SET = new Set(READONLY_TOOLS);
const MAX_TASK_BYTES = 1024 * 1024;
const PING_TIMEOUT_MS = 2500;
const LIST_TIMEOUT_MS = 20000;
const LAUNCH_TIMEOUT_MS = 60000;
const STOP_TIMEOUT_MS = 5000;
const ABORT_POLL_MS = 50;

let api;
const activeRunIds = new Set();

export default function registerPiBridge(pi) {
  api = pi;
  pi.registerCommand("pi-bridge", {
    description: "Internal pi-bridge transport; invoked by the pi-bridge adapter, not from chat.",
    handler: async (args, ctx) => {
      await handleCommand(args, ctx);
    },
  });
  pi.on("session_shutdown", () => {
    // Best-effort stop for detached (background) runs this process launched.
    for (const runId of [...activeRunIds]) void stopRun(runId);
    activeRunIds.clear();
  });
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function subscribe(event, handler) {
  const off = api.events.on(event, handler);
  return typeof off === "function" ? off : () => {};
}

function onceMatch(event, matches, timeoutMs) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let settled = false;
  let timer;
  const off = subscribe(event, payload => {
    if (settled || !matches(payload)) return;
    settled = true;
    clearTimeout(timer);
    off();
    resolve(payload);
  });
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      off();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${event}.`));
    }, timeoutMs);
    timer.unref?.();
  }
  return promise;
}

function eventRpcCall(method, params, timeoutMs) {
  const requestId = randomUUID();
  const pending = onceMatch(`${RPC_REPLY_PREFIX}${requestId}`, () => true, timeoutMs);
  try {
    api.events.emit(RPC_REQUEST_EVENT, {
      version: 1,
      requestId,
      method,
      ...(params !== undefined ? { params } : {}),
      source: { extension: "pi-bridge" },
    });
  } catch (error) {
    pending.catch(() => {});
    throw error;
  }
  return pending.then(reply => {
    if (!reply || reply.success !== true) {
      const detail = reply?.error ? ` (${reply.error.code}: ${reply.error.message})` : "";
      throw new Error(`pi-subagents RPC ${method} failed${detail}`);
    }
    return reply.data;
  });
}

function ping(timeoutMs = PING_TIMEOUT_MS) {
  return eventRpcCall("ping", undefined, timeoutMs);
}

function asyncCompleteEventName(pingData) {
  const name = pingData?.events?.asyncComplete;
  return typeof name === "string" && name ? name : ASYNC_COMPLETE_EVENT;
}

function parsePayload(args) {
  const text = typeof args === "string" ? args.trim() : "";
  if (!text) throw new Error("pi-bridge requires a JSON payload argument.");
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`pi-bridge payload is not valid JSON: ${messageOf(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("pi-bridge payload must be an object.");
  if (typeof value.dir !== "string" || !path.isAbsolute(value.dir) || !fs.statSync(value.dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("pi-bridge payload dir must be an existing absolute directory.");
  }
  if (typeof value.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/u.test(value.id)) {
    throw new Error("pi-bridge payload id must be an alphanumeric/dash request id.");
  }
  const payload = { dir: value.dir, id: value.id, op: value.op };
  if (value.op === "list") return payload;
  if (value.op !== "delegate" && value.op !== "resume") throw new Error(`Unknown pi-bridge op: ${String(value.op)}`);
  if (typeof value.role !== "string" || !value.role.trim() || value.role.length > 1024 || /[\r\n]/u.test(value.role)) {
    throw new Error("pi-bridge role must be a non-empty single-line name.");
  }
  if (typeof value.task !== "string" || !value.task.trim()) throw new Error("pi-bridge task must be non-empty text.");
  if (Buffer.byteLength(value.task, "utf8") > MAX_TASK_BYTES) throw new Error("pi-bridge task exceeds 1 MiB.");
  payload.role = value.role;
  payload.task = value.task;
  payload.readOnly = value.readOnly === true;
  payload.model = value.model;
  payload.thinking = value.thinking;
  if (typeof value.activityFile === "string" && path.isAbsolute(value.activityFile)) payload.activityFile = value.activityFile;
  if (value.op === "resume") {
    if (typeof value.runId !== "string" || !value.runId.trim() || value.runId.length > 256 || /[\r\n]/u.test(value.runId)) {
      throw new Error("pi-bridge resume requires a runId.");
    }
    payload.runId = value.runId;
  }
  return payload;
}

// Recover the reply target from a payload that failed validation so the
// adapter always gets an answer instead of a silent hang.
function salvageTarget(args) {
  try {
    const raw = JSON.parse(typeof args === "string" ? args : "");
    if (raw && typeof raw.dir === "string" && path.isAbsolute(raw.dir)
      && typeof raw.id === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/u.test(raw.id)) {
      return { dir: raw.dir, id: raw.id };
    }
  } catch { /* not recoverable */ }
  return undefined;
}

function writeReply(dir, id, reply) {
  if (!dir || !id) return;
  const file = path.join(dir, `${id}.json`);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(reply)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

async function handleCommand(args, ctx) {
  let payload;
  let reply;
  try {
    payload = parsePayload(args);
    reply = await dispatch(payload, ctx);
  } catch (error) {
    reply = { error: messageOf(error) };
    payload ??= salvageTarget(args);
  }
  try {
    writeReply(payload?.dir, payload?.id, reply);
  } catch (error) {
    console.error(`pi-bridge: failed to write reply: ${messageOf(error)}`);
  }
}

async function dispatch(payload, ctx) {
  if (payload.op === "list") {
    let pingData;
    try {
      pingData = await ping();
    } catch {
      return {
        roles: [],
        detail: "pi-subagents is not loaded in pi; named pi roles are unavailable. Generic pi runs still work. "
          + "Install the extension package once with: pi install npm:pi-subagents",
      };
    }
    return listRoles(pingData);
  }
  let pingData;
  try {
    pingData = await ping();
  } catch (error) {
    throw new Error(`Named pi roles require the pi-subagents extension (pi install npm:pi-subagents): ${messageOf(error)}`);
  }
  if (payload.op === "delegate") return delegate(payload, ctx, pingData);
  return resumeRun(payload, ctx, pingData);
}

function roleFromRow(row) {
  return {
    name: row.name,
    description: typeof row.description === "string" ? row.description : "",
    source: row.source,
    ...(Array.isArray(row.aliases) && row.aliases.length ? { aliases: [...row.aliases] } : {}),
    executable: row.executable !== false,
    runner: row.runner?.type ?? "pi",
    ...(row.tools ? { tools: [...(row.tools.names ?? []), ...(row.tools.mcpDirectTools ?? [])] } : {}),
    readOnly: isReadOnlySafe(row),
  };
}

async function slashList() {
  const requestId = randomUUID();
  const pending = onceMatch(SLASH_RESPONSE_EVENT, reply => reply?.requestId === requestId, LIST_TIMEOUT_MS);
  try {
    api.events.emit(SLASH_REQUEST_EVENT, { requestId, params: { action: "list", capabilities: true } });
  } catch (error) {
    pending.catch(() => {});
    throw error;
  }
  const reply = await pending;
  if (reply.isError) throw new Error(`pi-subagents listing failed: ${reply.errorText ?? "unknown error"}`);
  const capabilities = reply.result?.details?.agentCapabilities;
  if (!capabilities || !Array.isArray(capabilities.agents)) {
    throw new Error("pi-subagents listing returned no capability data (extension version too old).");
  }
  return capabilities.agents;
}

async function listRoles(pingData) {
  let rows;
  try {
    rows = await slashList();
  } catch (error) {
    return {
      roles: [],
      detail: `pi-subagents is loaded but its agent catalog is unavailable: ${messageOf(error)}. `
        + "Named runs still validate the exact role name at launch.",
    };
  }
  const roles = rows.map(roleFromRow).sort((left, right) => left.name.localeCompare(right.name));
  const executable = roles.filter(role => role.executable).length;
  const readOnly = roles.filter(role => role.readOnly).length;
  return {
    roles,
    detail: `pi-subagents: ${roles.length} roles, ${executable} executable, ${readOnly} read-only safe `
      + `(read-only safe means runner "pi" with only ${READONLY_TOOLS.join(", ")}). `
      + `RPC methods: ${Array.isArray(pingData?.methods) ? pingData.methods.join(", ") : "unknown"}.`,
  };
}

function isReadOnlySafe(row) {
  if (!row || row.executable === false) return false;
  if ((row.runner?.type ?? "pi") !== "pi") return false;
  const tools = row.tools;
  if (!tools || tools.ambient === true) return false;
  if ((tools.mcpDirectTools ?? []).length > 0) return false;
  if ((tools.mutationTools ?? []).length > 0) return false;
  return (tools.names ?? []).every(name => READONLY_TOOL_SET.has(name));
}

function findRole(rows, role) {
  return rows.find(row => row.name === role || (Array.isArray(row.aliases) && row.aliases.includes(role)));
}

async function delegate(payload, ctx, pingData) {
  let rows;
  try {
    rows = await slashList();
  } catch (error) {
    if (payload.readOnly) {
      throw new Error(`Read-only role runs require the pi-subagents catalog to verify the role: ${messageOf(error)}`);
    }
    rows = undefined;
  }
  const row = rows ? findRole(rows, payload.role) : undefined;
  if (rows && !row) {
    const names = rows.slice(0, 12).map(candidate => candidate.name).join(", ");
    throw new Error(`pi-subagents has no agent named '${payload.role}'.`
      + (names ? ` Known agents: ${names}${rows.length > 12 ? ", …" : ""}.` : ""));
  }
  if (payload.readOnly) {
    if (!isReadOnlySafe(row)) {
      const tools = row.tools ? [...(row.tools.names ?? []), ...(row.tools.mcpDirectTools ?? [])] : [];
      throw new Error(`Role '${payload.role}' is not compatible with read-only mode `
        + `(runner: ${row?.runner?.type ?? "pi"}, tools: ${tools.length ? tools.join(", ") : "ambient/default"}). `
        + `Read-only roles may use only: ${READONLY_TOOLS.join(", ")}.`);
    }
    await restrictSessionTools(ctx);
  }
  return runRetainedRole(payload, pingData);
}

function pickRunId(reply) {
  const details = reply?.details;
  for (const candidate of [details?.asyncId, details?.runId, reply?.runId]) {
    if (typeof candidate === "string" && candidate) return candidate;
  }
  return undefined;
}


function readTextIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function projectAsync(terminal, outputFile) {
  const runId = typeof terminal?.runId === "string" ? terminal.runId : (typeof terminal?.id === "string" ? terminal.id : undefined);
  const state = typeof terminal?.state === "string" ? terminal.state : (terminal?.success === true ? "complete" : "failed");
  if (state !== "complete") return { error: `pi-subagents run ${state}.`, ...(runId ? { runId } : {}) };
  const child = Array.isArray(terminal?.results) ? terminal.results[0] : undefined;
  const text = readTextIfExists(outputFile)
    ?? (typeof child?.output === "string" ? child.output : undefined)
    ?? (typeof terminal?.summary === "string" ? terminal.summary : undefined);
  if (typeof text !== "string" || !text.trim()) {
    return { error: "pi-subagents run completed without a captured result.", ...(runId ? { runId } : {}) };
  }
  return { text, ...(runId ? { runId } : {}) };
}

// Await a launch reply even when the run is aborted meanwhile, so a started
// run can still be stopped instead of leaking a detached runner.
async function launchDetached(guard, method, params) {
  const launch = eventRpcCall(method, params, LAUNCH_TIMEOUT_MS);
  const early = await Promise.race([
    launch.then(reply => ({ reply }), error => ({ error })),
    guard.promise.then(() => ({ aborted: true })),
  ]);
  if (early.aborted) {
    try {
      const lateId = pickRunId(await launch);
      if (lateId) await stopRun(lateId);
    } catch { /* the launch never completed */ }
    throw new Error("cancelled");
  }
  if ("error" in early) throw early.error;
  const runId = pickRunId(early.reply);
  if (!runId) throw new Error(`pi-subagents ${method} returned no run id.`);
  return { runId, asyncDir: early.reply.details?.asyncDir };
}

// Each spawn or resume gets a new directory. Read from byte zero even if the
// child started before the RPC reply, then drain once more before replying.
function followActivity(file, runId, asyncDir) {
  if (!file || typeof asyncDir !== "string" || !path.isAbsolute(asyncDir)) return;
  const events = path.join(asyncDir, "events.jsonl");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let fd;
  let streamed = false;

  function consume(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    if (frame?.subagentSource !== "child" || frame.subagentRunId !== runId || frame.subagentStepIndex !== 0) return;
    if (frame.type === "auto_retry_start" || (frame.type === "message_start" && frame.message?.role === "assistant")) {
      streamed = false;
    } else if (frame.type === "message_update" && frame.assistantMessageEvent?.type === "text_delta" && frame.assistantMessageEvent.delta) {
      streamed = true;
    } else if (frame.type === "message_end" && frame.message?.role === "assistant" && !streamed) {
      // pi-subagents 0.90 omits message_update from its detached log. Show
      // visible text blocks when each assistant message finishes, never the
      // mixed output log (which also contains the prompt and tool results).
      const content = frame.message.content;
      if (typeof content === "string") recordActivity(file, { type: "delta", text: content });
      else if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === "text") recordActivity(file, { type: "delta", text: part.text });
        }
      }
      return;
    }
    recordActivity(file, frame);
  }

  function drain() {
    try {
      fd ??= fs.openSync(events, "r");
      for (;;) {
        const size = fs.readSync(fd, buffer);
        if (!size) break;
        const lines = decoder.write(buffer.subarray(0, size)).split("\n");
        lines[0] = pending + lines[0];
        pending = lines.pop();
        for (const line of lines) consume(line);
      }
    } catch (error) {
      if (fd === undefined && error.code === "ENOENT") return;
      clearInterval(timer);
      timer = undefined;
      console.error(`pi-bridge: could not follow child activity: ${messageOf(error)}`);
    }
  }

  let timer = setInterval(drain, 100);
  timer.unref?.();
  return () => {
    if (timer) drain();
    clearInterval(timer);
    if (fd !== undefined) fs.closeSync(fd);
  };
}

async function runRetainedRole(payload, pingData) {
  const guard = createAbortGuard(payload.dir, payload.id);
  let runId;
  let finishActivity;
  const early = new Map();
  const terminal = Promise.withResolvers();
  const output = path.join(payload.dir, `${payload.id}.output`);
  const offComplete = subscribe(asyncCompleteEventName(pingData), frame => {
    const id = frame?.runId ?? frame?.id;
    if (id && runId === id) terminal.resolve(frame);
    else if (id && !runId) early.set(id, frame);
  });
  try {
    const target = payload.op === "resume"
      ? { id: payload.runId, message: payload.task }
      : { agent: payload.role, task: payload.task,
          ...(payload.model ? { model: payload.thinking ? `${payload.model}:${payload.thinking}` : payload.model } : {}) };
    const method = payload.op === "resume" ? "resume" : "spawn";
    const launch = await launchDetached(guard, method, { ...target, output, outputMode: "file-only" });
    runId = launch.runId;
    activeRunIds.add(runId);
    if (payload.activityFile) finishActivity = followActivity(payload.activityFile, runId, launch.asyncDir);
    const result = early.get(runId) ?? await withAbort(guard, terminal.promise, () => stopRun(runId));
    return projectAsync(result, output);
  } finally {
    if (runId) activeRunIds.delete(runId);
    offComplete();
    guard.stop();
    finishActivity?.();
  }
}

async function stopRun(runId) {
  try {
    await eventRpcCall("stop", { id: runId }, STOP_TIMEOUT_MS);
  } catch (error) {
    console.error(`pi-bridge: failed to stop run ${runId}: ${messageOf(error)}`);
  }
}

async function resumeRun(payload, ctx, pingData) {
  if (!pingData?.capabilities?.resume) {
    throw new Error("The installed pi-subagents does not expose the RPC resume capability; named-role continuation is unavailable.");
  }
  if (payload.readOnly) await restrictSessionTools(ctx);
  return runRetainedRole(payload, pingData);
}

// --- read-only enforcement -------------------------------------------------

// Registers the documented pi-subagents capability ceiling for this session so
// delegated children (and their nested children) can only use read-only tools.
// Prefers the package's exported registerSubagentCapabilityCeiling; falls back
// to writing the versioned registry entry the package resolves at launch.
async function restrictSessionTools(ctx) {
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("Cannot enforce read-only mode: no active pi session id for the capability ceiling.");
  }
  // The parent session must never mutate: pin its tools for any later turn.
  try {
    api.setActiveTools?.([...READONLY_TOOLS]);
  } catch (error) {
    console.error(`pi-bridge: could not pin the parent session tools: ${messageOf(error)}`);
  }
  const ceiling = { allowedTools: [...READONLY_TOOLS], denyExtensions: true };
  let importError;
  try {
    const entry = await importCeilingModule();
    if (typeof entry?.registerSubagentCapabilityCeiling === "function") {
      entry.registerSubagentCapabilityCeiling({ sessionId, source: "pi-bridge", ceiling });
      return;
    }
    importError = new Error("the package does not export registerSubagentCapabilityCeiling");
  } catch (error) {
    importError = error;
  }
  console.error(`pi-bridge: using the capability-ceiling registry directly (${messageOf(importError)}).`);
  registerCeilingViaRegistry(sessionId);
}

function registerCeilingViaRegistry(sessionId) {
  const key = Symbol.for(CEILING_REGISTRY_KEY);
  const existing = globalThis[key];
  const registry = existing instanceof Map ? existing : (() => {
    const created = new Map();
    globalThis[key] = created;
    return created;
  })();
  let session = registry.get(sessionId);
  if (!(session instanceof Map)) {
    session = new Map();
    registry.set(sessionId, session);
  }
  session.set(Symbol("pi-bridge"), {
    source: "pi-bridge",
    ceiling: {
      version: 1,
      allowedTools: [...READONLY_TOOLS],
      denyExtensions: true,
      sources: ["pi-bridge"],
    },
  });
}

// The installed package path is only known at runtime (npm, git, or a copied
// extension directory), so this import cannot be static.
async function importCeilingModule() {
  const root = locatePackageRoot();
  if (!root) throw new Error("pi-subagents package root not found");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const entry = manifest.exports?.["./capability-ceiling"];
  const target = typeof entry === "string" ? entry : entry?.default;
  if (typeof target !== "string" || !/\.(js|mjs|cjs)$/u.test(target)) {
    throw new Error(`unsupported capability-ceiling export target ${JSON.stringify(target)}`);
  }
  return await import(pathToFileURL(path.resolve(root, target)).href);
}

function locatePackageRoot() {
  const starts = [];
  try {
    for (const tool of api.getAllTools?.() ?? []) {
      if (tool?.name === "subagent" && typeof tool.sourceInfo?.path === "string") starts.push(tool.sourceInfo);
    }
  } catch { /* tool API unavailable */ }
  try {
    const known = /^(run|subagents|subagents-stop|subagents-guide|subagent-cost)$/u;
    for (const command of api.getCommands?.() ?? []) {
      if (command?.source === "extension" && known.test(command.name ?? "") && typeof command.sourceInfo?.path === "string") {
        starts.push(command.sourceInfo);
      }
    }
  } catch { /* command API unavailable */ }
  for (const info of starts) {
    const root = findPackageRoot(typeof info.baseDir === "string" && info.baseDir ? info.baseDir : path.dirname(info.path));
    if (root) return root;
  }
  return undefined;
}

function findPackageRoot(start) {
  let dir = path.resolve(start);
  for (let depth = 0; depth < 8; depth++) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (manifest?.name === "pi-subagents") return dir;
    } catch { /* keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

// --- cancellation ----------------------------------------------------------

// The adapter drops `<id>.abort` into the bridge directory when its runner
// aborts; Pi's own RPC abort does not reach extension command handlers.
function createAbortGuard(dir, id) {
  const file = path.join(dir, `${id}.abort`);
  const { promise, resolve } = Promise.withResolvers();
  let fired = false;
  let watcher;
  let timer;
  const cleanup = () => {
    try { watcher?.close(); } catch { /* already closed */ }
    clearInterval(timer);
    watcher = undefined;
    timer = undefined;
  };
  const check = () => {
    if (fired || !fs.existsSync(file)) return;
    fired = true;
    cleanup();
    resolve();
  };
  try { watcher = fs.watch(dir, () => check()); } catch { /* polling covers it */ }
  timer = setInterval(check, ABORT_POLL_MS);
  timer.unref?.();
  check();
  return {
    promise,
    stop() {
      fired = true;
      cleanup();
    },
  };
}

async function withAbort(guard, work, onAbort) {
  const outcome = await Promise.race([
    work.then(value => ({ value }), error => ({ error })),
    guard.promise.then(() => ({ aborted: true })),
  ]);
  if (outcome.aborted) {
    try {
      await onAbort();
    } catch (error) {
      console.error(`pi-bridge: abort cleanup failed: ${messageOf(error)}`);
    }
    throw new Error("cancelled");
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}
