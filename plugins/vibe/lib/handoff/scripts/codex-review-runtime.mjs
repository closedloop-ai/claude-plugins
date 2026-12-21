// Read a managed Codex reviewer's exact completed turn from App Server.
// Its saved MCP items have type mcpToolCall with server, tool and status:
// https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/thread_history.rs
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { finalBodyLines, finalMarker, read as readHelpers, readHelperInput, registrationFingerprint, resolveHelperBrief, verifiedFinalReport } from "../../fleet-orchestrator/scripts/helpers.mjs";
import { resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { assembleProviderText, providerDataOr, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { evidenceArray } from "./handoff-evidence.mjs";
import { agentFrontmatterName } from "../../vibe/scripts/agent-frontmatter.mjs";
import { graphAliases } from "./mcp-tool-names.mjs";
import { boundReviewContext, reviewDoctrine } from "./review-context.mjs";
import { findingProblems } from "../../../skills/fleet-orchestrator/scripts/finding-brief.mjs";
import { managedFindingsRecord } from "../../vibe/scripts/visual-critic-evidence.mjs";
import { connectViaProxy, daemonSocket } from "../../codex-fleet-monitor/scripts/liveness.mjs";
import { beginReviewPass, claimReviewMember, finishReviewPass, reviewCandidate, reviewPassFor, recordReviewFollowUp, warnReview } from "./code-review-pass.mjs";
import { DATABASE_REVIEW_ROLE } from "./database-change-gate.mjs";
import { sameSource, sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { readEvidence, evidenceObject } from "./handoff-evidence.mjs";
import { findCli } from "../../../skills/vibe/scripts/plugin-cli.mjs";

/** Use the same installed executable to discover a daemon and connect its proxy. */
function connectReviewProxy(discover, connect, resolveCli = findCli) {
  const codex = resolveCli("codex");
  if (!codex) throw new Error("Could not find a Codex executable on PATH or in the ChatGPT app bundle");
  return connect(discover(codex), codex);
}

/** Admit roles that use the managed source and finding receipt, excluding visual-only critics. */
function isSupportedReceiptRole(resolveReviewRole, role) {
  try { return role !== "visual-qa-critic" && resolveReviewRole(role) === role; } catch { return false; }
}

/** Open the independent receipt reader's proxy connection. */
export function reviewReadClient({ discover = daemonSocket, connect = connectViaProxy, resolveCli } = {}) {
  return connectReviewProxy(discover, connect, resolveCli);
}

function nativeMcpName(item) {
  return `mcp__${item.server.replaceAll("-", "_")}__${item.tool}`;
}

/** Completed turn and machine-observed successful MCP calls, or a refusal. */
export function observedCodexTurn(thread, sessionId, turnId) {
  if (thread?.id !== sessionId) throw new Error("App Server returned another native reviewer thread");
  const turn = Array.isArray(thread.turns) ? thread.turns.find(item => item?.id === turnId) : null;
  if (turn?.status !== "completed" || !Array.isArray(turn.items) || turn.items.length === 0 || turn.itemsView === "notLoaded") {
    throw new Error("App Server has no loaded completed reviewer turn and items");
  }
  const toolCalls = turn.items.filter(item => item?.type === "mcpToolCall" && item.status === "completed"
    && typeof item.server === "string" && typeof item.tool === "string")
    .map(nativeMcpName);
  const failedToolCalls = turn.items.filter(item => item?.type === "mcpToolCall" && item.status === "failed"
    && typeof item.server === "string" && typeof item.tool === "string")
    .map(item => ({ name: nativeMcpName(item), error: String(item.error?.message ?? item.error ?? item.message ?? "tool call failed") }));
  return { sessionId, turnId, status: "completed", ...(thread.cwd ? { cwd: realpathSync(thread.cwd) } : {}), toolCalls, failedToolCalls };
}

/** Describe an observed graph approval refusal for the review advisory. */
export function codexGraphSetupProblem(runtime, aliases) {
  const deniedCall = runtime?.failedToolCalls?.find(call => aliases.includes(call.name)
    && /approval|not approved|requires approval/i.test(call.error));
  return deniedCall ? `Codex reviewer graph tool ${deniedCall.name} was refused by the approval policy. Approve graph reads for any follow-up checks.` : null;
}

/** Read one exact completed turn and its raw App Server items. */
export async function readCodexTurnItems(sessionId, turnId, client) {
  const owned = client ?? reviewReadClient();
  try {
    if (!client) await owned.initialize();
    const { thread } = await owned.request("thread/read", { threadId: sessionId, includeTurns: false });
    let cursor;
    let turn = null;
    do {
      const page = await owned.request("thread/turns/list", { threadId: sessionId, limit: 50, sortDirection: "desc", itemsView: "notLoaded", ...(cursor ? { cursor } : {}) });
      turn = (page?.data ?? []).find(item => item?.id === turnId) ?? turn;
      cursor = turn ? null : page?.nextCursor ?? null;
    } while (cursor);
    if (!turn || turn.status !== "completed") throw new Error("App Server did not return the exact completed reviewer turn");
    const items = [];
    cursor = undefined;
    do {
      const page = await owned.request("thread/items/list", { threadId: sessionId, turnId, limit: 100, sortDirection: "asc", ...(cursor ? { cursor } : {}) });
      items.push(...(page?.data ?? []).map(entry => entry?.item).filter(Boolean));
      cursor = page?.nextCursor ?? null;
    } while (cursor);
    return { thread, turn, items };
  } finally { if (!client) owned.close(); }
}

/** Read one exact thread through the repository's existing App Server client. */
export async function readCodexReviewTurn(sessionId, turnId, client) {
  const { thread, turn, items } = await readCodexTurnItems(sessionId, turnId, client);
  // The summary marker describes thread/turns/list, before these item pages were loaded.
  const loadedTurn = { ...turn, items };
  delete loadedTurn.itemsView;
  return observedCodexTurn({ ...thread, turns: [loadedTurn] }, sessionId, turnId);
}

const helperCli = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));

/** Use the ledger's guarded command entry for each transition, including its file lock. */
function helperAction(orchDir, action, name, ...args) {
  execFileSync(process.execPath, [helperCli, orchDir, action, name, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** The Codex host's core client owns daemon discovery, the transport and the live connection. */
export async function managedReviewClient({ core, resolveCli } = {}) {
  const { AppServerClient, initializeClient, managedDaemon } = core ?? await import("../../../skills/cl-sweep/scripts/core-client-process.mjs");
  const client = connectReviewProxy(codex => managedDaemon({ runtime: "codex", codex }).socketPath,
    (socket, codex) => new AppServerClient({ runtime: "codex", transport: "proxy", socket, codex }), resolveCli);
  try { await initializeClient(client); return client; }
  catch (error) { client.close(); throw error; }
}

/** Approve only recorded graph reads advertised by the live server and the bound provider. */
export async function graphReadConfig(client, reads, binding, onMissing = () => {}) {
  const operations = new Set(providerDataOr(binding, "graph", "operations", []));
  const requested = reads.filter(read => read.service === "graph" && read.access === "read").map(read => ({
    read, aliases: graphAliases([read]), policies: new Set(),
  }));
  if (!requested.length) return undefined;
  if (!operations.size) {
    onMissing(`Could not approve reviewer graph reads ${requested.map(({ read }) => read.name).join(", ")}: no provider graph operations are bound`);
    return undefined;
  }
  let cursor;
  do {
    const page = await client.request("mcpServerStatus/list", { limit: 20, ...(cursor ? { cursor } : {}) });
    for (const server of page.data) {
      // Only bare configuration key segments are admitted. Use the server's
      // configured spelling, including dashes hidden by tool name normalization.
      if (!/^[A-Za-z0-9_-]+$/.test(server.name)) continue;
      if (server.pluginId && !/^[A-Za-z0-9_@-]+$/.test(server.pluginId)) continue;
      const owner = server.pluginId ? `plugins.${server.pluginId}.mcp_servers` : "mcp_servers";
      for (const [key, definition] of Object.entries(server.tools ?? {})) {
        // App Server indexes its catalog by callable name. Its descriptor carries
        // the raw name the policy looks up on execution.
        const tool = definition.name ?? key;
        if (!/^[A-Za-z0-9_-]+$/.test(tool) || definition.annotations?.readOnlyHint === false) continue;
        const canonical = tool.replaceAll("-", "_");
        const alias = nativeMcpName({ server: server.name, tool });
        if (!operations.has(canonical)) continue;
        for (const { read, aliases, policies } of requested) {
          if (read.operation === canonical && aliases.includes(alias)) {
            policies.add(`${owner}.${server.name}.tools.${tool}.approval_mode`);
          }
        }
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  const config = {};
  for (const { read, policies } of requested) {
    if (policies.size === 1) config[[...policies][0]] = "approve";
    else onMissing(`Could not approve reviewer graph read ${read.name}: ${policies.size
      ? "the App Server catalog returned multiple applicable policy keys" : "no matching permitted read appeared in the App Server catalog"}`);
  }
  return Object.keys(config).length ? config : undefined;
}

async function reviewerGraphConfig(client, reads, binding) {
  try { return await graphReadConfig(client, reads, binding, warnReview); }
  catch (error) { warnReview(`Could not prepare reviewer graph reads: ${error.message}`); return undefined; }
}

/** Resolve shared catalog approvals before the team reserves or starts a pass. */
async function discoverTeamGraph(worktree, reads, openClient) {
  if (!graphAliases(reads).length) return undefined;
  let client;
  try {
    client = await openClient();
    return await reviewerGraphConfig(client, reads, sessionBinding(worktree));
  } catch (error) {
    warnReview(`Could not prepare reviewer graph reads: ${error.message}`);
    return undefined;
  } finally { client?.close(); }
}

/** Allocate a fresh cwd-bound thread on the caller's initialized managed client. */
async function startReadOnlyThread({ stateFile, worktree, helper, model, effort, config }, client) {
  const { initializeSession, startThread } = await import("../../../skills/cl-sweep/scripts/native-app-server-orchestrator.mjs");
  const { DEFAULT_REASONING_EFFORT } = await import("../../../skills/cl-sweep/scripts/model-policy.mjs");
  const { listModels } = await import("../../../skills/cl-sweep/scripts/model-catalog.mjs");
  const modelCatalog = await listModels(client);
  const session = initializeSession({ stateFile, cwd: worktree, serviceName: helper, approvalPolicy: "never",
    sandbox: "read-only", model: model, effort: effort ?? DEFAULT_REASONING_EFFORT, modelCatalog, config });
  if (session.options.model !== model) throw new Error("The managed Codex App Server cannot run the requested review model " + model);
  // Both operations share one initialized connection, including the first turn on a newly allocated thread.
  const connection = { client, initializeClient: async () => {} };
  const { threadId } = await startThread({ stateFile }, connection);
  return { threadId, connection };
}

/** Dispatch one human QA guide. Return its durable session so the operator can continue in the same thread. */
export async function launchQaGuide(input, openClient = managedReviewClient, resolvePull) {
  const { prepareGuide, loadGuideSkill } = await import("./qa-guide-brief.mjs");
  const worktree = realpathSync(input.worktree);
  const orchDir = realpathSync(resolveWorkDir(input.orchDir).dir);
  if (orchDir === worktree || orchDir.startsWith(worktree + path.sep)) throw new Error("QA guide state belongs outside the source worktree");
  if (!input.writerThread?.trim()) throw new Error("Identify the PR writer thread before dispatch");
  const brief = prepareGuide(resolveHelperBrief(orchDir, input.brief), worktree, resolvePull);
  const client = await openClient();
  try {
    const skill = await loadGuideSkill(client, worktree);
    const stateFile = path.join(mkdtempSync(path.join(orchDir, "codex-qa-guide-")), "session.json");
    const { threadId, connection } = await startReadOnlyThread({ stateFile, worktree, helper: input.helper, model: input.model }, client);
    if (threadId === input.writerThread) throw new Error("QA guide received the PR writer thread");
    const { startTurn } = await import("../../../skills/cl-sweep/scripts/native-app-server-orchestrator.mjs");
    const { turnId } = await startTurn({ stateFile, prompt: [brief, skill].join("\n\n") }, connection);
    return { threadId, turnId, stateFile };
  } finally { client.close(); }
}

function previousManagedReview(orchDir, worktree) {
  const times = Object.values(readHelpers(orchDir))
    .filter(helper => helper.worktree === worktree && helper.acceptedAt && !helper.reviewPass && helper.role !== "visual-qa-critic" && helper.requiresFinal)
    .map(helper => Date.parse(helper.acceptedAt)).filter(Number.isFinite);
  return times.length ? { startedAt: Math.max(...times) } : null;
}

/** Read and assemble the exact definition that will be registered, before opening a reviewer. */
function reviewerDefinition(role, binding, worktree, agentDefinition) {
  const critic = role === "visual-qa-critic";
  const definitionPath = critic ? realpathSync(path.resolve(worktree, agentDefinition))
    : fileURLToPath(new URL(`../../../agents/${role}.md`, import.meta.url));
  if (critic && !definitionPath.startsWith(worktree + path.sep)) throw new Error("The critic definition must belong to the source repository");
  if (realpathSync(definitionPath) !== definitionPath) throw new Error("Canonical reviewer definition must be inside its owning plugin");
  const definition = readHelperInput(definitionPath);
  if (critic && agentFrontmatterName(definition.text) !== role) throw new Error("Canonical repository agent definition does not name visual-qa-critic");
  const origin = critic || (!existsSync(new URL("../../../provider/provider.json", import.meta.url)) &&
    existsSync(new URL("../../../../../.git", import.meta.url))) ? "source checkout" : "built release";
  const launcher = fileURLToPath(new URL("../../../skills/vibe/scripts/dist/codex-reviewer.mjs", import.meta.url));
  return { definitionPath, definition, assembled: assembleProviderText(definition.text, binding, { origin, launcher }) };
}

/** Start one pass and dispatch its independent read-only reviewers as a team. */
export async function runManagedReviewTeam(input, { run = runManagedReviewer, accept = acceptManagedReviewer,
  openGraphClient = run === runManagedReviewer ? managedReviewClient : undefined } = {}) {
  const location = resolveWorkDir(input.orchDir);
  const orchDir = realpathSync(location.dir);
  // Validate the common inputs before claiming the pass.
  const brief = readHelperInput(resolveHelperBrief(orchDir, input.brief));
  boundReviewContext(brief.text, input.worktree, orchDir);
  const capabilityEvidence = readHelperInput(input.capabilities);
  const capability = evidenceArray(capabilityEvidence);
  if (capability.some(item => item.access !== "read")) throw new Error("Reviewers require read-only capabilities");
  const legacyPrior = previousManagedReview(orchDir, realpathSync(input.worktree));
  const candidate = reviewCandidate(input);
  const diagnostics = [...new Set(candidate.warnings)];
  if (!candidate.database || diagnostics.length) {
    const detail = diagnostics.join("; ").replace(/\s*[\r\n]+\s*/g, " ") || "the comparison could not be checked";
    warnReview(`Database publication evidence is missing or unclear: ${detail}`);
  }
  const pass = beginReviewPass({ ...input, program: location.program ? orchDir : undefined, legacyPrior, candidate, team: true }, {
    warn(message) {
      if (!diagnostics.includes(message)) warnReview(message);
    },
  });
  const result = members => ({ pass: pass.file, number: pass.number, head: pass.source.head,
    status: members.every(member => "receipt" in member) ? "completed" : "incomplete", members });
  const definitions = new Map();
  const failures = new Map();
  const worktree = realpathSync(input.worktree);
  const binding = sessionBinding(worktree);
  for (const role of pass.roles) {
    try { definitions.set(role, reviewerDefinition(role, binding, worktree)); }
    catch (error) { failures.set(role, error.message); }
  }
  if (failures.size) {
    finishReviewPass(pass, []);
    return result(pass.roles.map(role => ({ role, status: "not-run",
      error: failures.get(role) ?? `Team launch stopped before any reviewer started: ${failures.keys().next().value} could not assemble its definition` })));
  }

  const config = openGraphClient && await discoverTeamGraph(worktree, capability, openGraphClient);
  const graph = { config, capabilities: capabilityEvidence.fingerprint };
  const completed = [];
  const accepted = [];
  const results = await Promise.allSettled(pass.roles.map(async role => {
    const member = { ...input, orchDir, role, helper: `${input.helper}-${pass.attempt}-${role.slice(5)}`, pass: pass.file };
    const review = await run(member, undefined, { graph, preparedDefinition: definitions.get(role) });
    completed.push(role);
    const receipt = await accept({ ...member, report: review.report });
    accepted.push(role);
    return { role, ...review, ...receipt };
  }));
  finishReviewPass(pass, completed, accepted);
  return result(results.map((member, index) => member.status === "fulfilled" ? member.value
    : { role: pass.roles[index], error: member.reason?.message ?? String(member.reason) }));
}

/** Run a read-only managed turn and save the actual final answer. Acceptance is a separate coordinator action. */
export async function runManagedReviewer(input, openClient = managedReviewClient, { directory: ownedDirectory, graph, preparedDefinition } = {}) {
  const { nativeReviewResult, resolveReviewRole, reviewGraphAdvisory } = await import("./review-receipts.mjs");
  const { REASONING_EFFORTS } = await import("../../../skills/cl-sweep/scripts/model-policy.mjs");
  if (input.effort !== undefined && !REASONING_EFFORTS.includes(input.effort)) {
    throw new Error(`Unknown reviewer effort: ${input.effort}. Use one of ${REASONING_EFFORTS.join(", ")}`);
  }
  input = { ...input, role: resolveReviewRole(input.role) };
  const critic = input.role === "visual-qa-critic";
  if (!critic && !isSupportedReceiptRole(resolveReviewRole, input.role)) throw new Error("Unknown native review role: " + input.role);
  if (critic !== Boolean(input.agentDefinition)) throw new Error("Only visual-qa-critic runs require --agent-definition <repo-agent-file>");
  const { runTurn, parseGenericCallback, EVENT_PREFIX } =
    await import("../../../skills/cl-sweep/scripts/native-app-server-orchestrator.mjs");
  const worktree = realpathSync(input.worktree);
  const orchDir = realpathSync(resolveWorkDir(input.orchDir).dir);
  if (orchDir === worktree || orchDir.startsWith(worktree + path.sep)) throw new Error("Reviewer evidence belongs outside the source worktree");
  if (Object.hasOwn(readHelpers(orchDir), input.helper)) throw new Error("Choose a fresh reviewer helper name");
  const capabilities = readHelperInput(input.capabilities);
  if (graph && !isDeepStrictEqual(graph.capabilities, capabilities.fingerprint)) throw new Error("Team capability evidence changed before reviewer launch");
  const reads = evidenceArray(capabilities);
  const binding = sessionBinding(worktree);
  const aliases = graphAliases(reads);
  if (reads.some(capability => capability.access !== "read")) throw new Error("Reviewers require read-only capabilities");
  const brief = readHelperInput(resolveHelperBrief(orchDir, input.brief));
  const criteria = boundReviewContext(brief.text, worktree, orchDir, undefined, { ticketless: critic });
  const { definitionPath, definition, assembled } = preparedDefinition ??
    reviewerDefinition(input.role, binding, worktree, input.agentDefinition);
  const pass = critic ? null : claimReviewMember(worktree, input.pass, input.role, input.helper, "launch",
    { approval: input.approval, program: resolveWorkDir(input.orchDir).program ? orchDir : undefined,
      legacyPrior: previousManagedReview(orchDir, worktree) });
  if (input.role === DATABASE_REVIEW_ROLE && !pass.databaseEvidence) {
    warnReview("Database publication evidence is missing or unclear; continuing with the database reviewer.");
  }
  const directory = ownedDirectory ?? mkdtempSync(path.join(orchDir, "codex-review-"));
  const stateFile = path.join(directory, "session.json");
  const report = path.join(directory, "report.json");
  const deliverable = path.join(directory, "final.txt");
  const client = await openClient();
  let helper;
  let activeTurn;
  try {
    const config = graph ? graph.config : await reviewerGraphConfig(client, reads, binding);
    const { threadId, connection } = await startReadOnlyThread({ stateFile, worktree, helper: input.helper, model: input.model, effort: input.effort, config }, client);
    const kind = critic ? "critic" : input.role === "vibe-verify-worker" ? "verifier" : "reviewer";
    helperAction(orchDir, "start", input.helper, "--kind", kind,
      "--runtime", "codex", "--role", input.role, "--agent-definition", definitionPath, "--worker-id", threadId,
      "--worktree", worktree, "--brief", input.brief, "--capabilities", capabilities.fingerprint.path,
      ...(pass?.file ? ["--review-pass", pass.file] : []));
    const registered = readHelpers(orchDir)[input.helper];
    if (registered?.workerId !== threadId) throw new Error("Managed reviewer registration changed after start");
    helper = registered;
    if (critic && helper.source.diffSha256 !== createHash("sha256").digest("hex")) {
      throw new Error("Code review and verification may run on the uncommitted diff. Run the head-bound visual QA critic on a local unpushed commit. After any fix (amend or new commit), rerun the critic on the new head before --ready.");
    }
    if (!isDeepStrictEqual(helper.agentDefinition, definition.fingerprint) || !isDeepStrictEqual(helper.capabilities, capabilities.fingerprint) ||
        !isDeepStrictEqual(helper.briefEvidence, brief.fingerprint) || !isDeepStrictEqual(helper.reviewCriteria, criteria)) throw new Error("Reviewer inputs changed before registration");
    const instruction = [
      "You are a read-only reviewer. Follow the canonical agent definition at " + definitionPath + ". Resolve its relative paths from that file.",
      assembled, brief.text, reviewDoctrine,
      input.role === DATABASE_REVIEW_ROLE && pass.databaseEvidence ? `You are the database sub-agent in this code review team. Review head ${pass.source.head} against ${pass.base} using the workload and cost evidence for ${pass.databaseEvidence}.` : "",
      critic ? "" : "The orchestrator decides what to do with advisory code findings.",
      reads.length ? "Use only these MCP reads: " + reads.map(read => read.name).join(", ") : "Do not call MCP tools.",
      aliases.length ? "Try a relevant graph read from " + aliases.join(", ") + ". Report any approval refusal." : "",
      "Return one JSON object followed by the exact FINAL line. Copy the supplied runtime, role, workerId (strings), source (object with head, diffSha256 and treeSha256 strings), and completion (object with sessionId, turnId and status strings). Supply findings as an array of finding objects and observedToolCalls as an array of strings describing tools used. Use [] for either empty list.",
      critic ? "Return the supplied head and a findings array. Each finding needs boolean touchedSurface. Include a disposition only for an actual fixing commit or follow-up ticket. Preserve unresolved findings for the writer." : "",
      "Use the identity and FINAL line supplied in the follow-up message for this turn. Verify and cite every finding's material premises. Make no changes.",
    ].filter(Boolean).join("\n\n");
    const finished = await runTurn({ stateFile, prompt: instruction, deliver: false, timeoutMs: 30 * 60 * 1000 }, {
      ...connection,
      afterRemoteTurnStart: async ({ turn }) => {
        activeTurn = { threadId, turnId: turn.id };
        const completion = { sessionId: threadId, turnId: turn.id, status: "completed" };
        const fields = { runtime: "codex", role: input.role, workerId: threadId, source: helper.source, completion,
          ...(critic ? { head: helper.source.head } : {}) };
        const result = await client.request("turn/steer", { threadId, expectedTurnId: turn.id,
          input: [{ type: "text", text: "Use these fields: " + JSON.stringify(fields) + "\nLast line: " + finalMarker(helper, completion) }] });
        if (result.turnId !== turn.id) throw new Error("App Server steered another review turn");
      },
      parseEvent(message, context) {
        activeTurn = undefined;
        // The child's delivered bytes are the evidence. The managed session's separate lifecycle event contains no findings.
        writeFileSync(deliverable, message, { flag: "wx", mode: 0o600 });
        return parseGenericCallback(EVENT_PREFIX + JSON.stringify({ event_id: randomUUID(), kind: "review",
          status: "completed", terminal: true, payload: {} }), context);
      },
    });
    const observed = await readCodexReviewTurn(threadId, finished.turnId, client);
    const setupProblem = codexGraphSetupProblem(observed, aliases);
    const graphWarning = setupProblem || (aliases.length && !observed.toolCalls.some(name => aliases.includes(name)))
      ? reviewGraphAdvisory({ role: input.role, worktree, problem: setupProblem ?? undefined }) : null;
    let findings;
    let reviewWarnings = [];
    if (critic) {
      const completion = { sessionId: threadId, turnId: finished.turnId, status: "completed" };
      const result = nativeReviewResult(finalBodyLines(readFileSync(deliverable, "utf8"), helper, completion), helper, completion);
      if (result.head !== helper.source.head || !isDeepStrictEqual(result.source, helper.source) ||
          result.role !== input.role || result.runtime !== "codex" || result.workerId !== threadId ||
          !isDeepStrictEqual(result.completion, completion)) throw new Error("Critic findings differ from the registered head or completed turn");
      if (!Array.isArray(result.findings) || result.findings.some(finding => typeof finding?.touchedSurface !== "boolean")) {
        throw new Error("Critic findings must be a list with a boolean touchedSurface on each entry");
      }
      if (result.findings.length) {
        const problems = findingProblems(result.findings);
        if (problems.length) throw new Error("Critic findings need actionable evidence: " + problems.join("; "));
      }
      findings = managedFindingsRecord(result);
      reviewWarnings = result.reviewWarnings ?? [];
    }
    // A critic's findings file exists before finalization, so the final report fingerprints it (and the turn that
    // the App Server confirmed completed in this checkout) for the accepted critic record the visual QA gate reads.
    const visualQa = path.join(directory, "findings.json");
    const completionEvent = path.join(directory, "completion-event.json");
    if (critic) {
      writeFileSync(visualQa, JSON.stringify(findings) + "\n", { flag: "wx", mode: 0o600 });
      writeFileSync(completionEvent, JSON.stringify({ thread: { id: observed.sessionId, ...(observed.cwd ? { cwd: observed.cwd } : {}),
        turns: [{ id: observed.turnId, status: observed.status }] } }) + "\n", { flag: "wx", mode: 0o600 });
    }
    helperAction(orchDir, "final", input.helper, "--deliverable", deliverable, "--session-id", threadId,
      "--turn-id", finished.turnId, "--out", report, ...(critic ? ["--findings", visualQa, "--completion-event", completionEvent] : []));
    for (const warning of reviewWarnings) warnReview(`${input.role}: ${warning}`);
    // The accept step names this report: `helpers.mjs <orchDir> accepted <name> --report <report>`.
    const advisories = graphWarning ? { advisories: [graphWarning] } : {};
    if (critic) return { threadId, visualQa, report, ...advisories };
    return { threadId, report, deliverable, ...advisories };
  } catch (error) {
    const cleanup = [];
    if (activeTurn) {
      try { await client.request("turn/interrupt", activeTurn); }
      catch (failure) { cleanup.push("interrupt: " + failure.message); }
    }
    if (helper) {
      try { helperAction(orchDir, "abandoned", input.helper, "--if-registration", registrationFingerprint(helper), "--reason", "Managed review did not finalize"); }
      catch (failure) { cleanup.push("abandon: " + failure.message); }
    }
    if (cleanup.length) throw new Error(error.message + "; cleanup: " + cleanup.join("; "), { cause: error });
    throw error;
  } finally { client.close(); }
}

/** Record the coordinator's acceptance and capture the native receipt using its registered report. */
export async function acceptManagedReviewer(input, runtimeRead = readCodexReviewTurn) {
  const { captureNativeReviewReceipt, resolveReviewRole } = await import("./review-receipts.mjs");
  const orchDir = realpathSync(resolveWorkDir(input.orchDir).dir);
  const helper = readHelpers(orchDir)[input.helper];
  const report = realpathSync(input.report);
  const directory = path.dirname(report);
  if (!helper?.finalizedAt || helper.abandonedAt || helper.loadedSkill?.runtime !== "codex" ||
      !isSupportedReceiptRole(resolveReviewRole, helper.role) || helper.finalReportPath !== report ||
      path.dirname(directory) !== orchDir || !path.basename(directory).startsWith("codex-review-") || path.basename(report) !== "report.json") {
    throw new Error("Use the finalized report returned by this managed reviewer");
  }
  if (!helper.acceptedAt) helperAction(orchDir, "accepted", input.helper, "--report", report);
  const receipt = path.join(directory, "receipt.json");
  await captureNativeReviewReceipt({ worktree: helper.worktree, orchDir, helperName: helper.name, outFile: receipt, role: helper.role,
    pass: input.pass ?? helper.reviewPass }, runtimeRead);
  return { threadId: helper.workerId, receipt };
}

/** Add an answer to a finished managed review without replacing its original deliverable or receipt. */
export async function followUpManagedReviewer(input, openClient = managedReviewClient) {
  const orchDir = realpathSync(resolveWorkDir(input.orchDir).dir);
  const matches = Object.values(readHelpers(orchDir)).filter(helper => helper.workerId === input.threadId && helper.kind === "reviewer"
    && helper.loadedSkill?.runtime === "codex" && helper.finalizedAt && !helper.abandonedAt);
  const [helper] = matches;
  if (matches.length !== 1) throw new Error("Use the session ID of a finalized managed reviewer in this program");
  const recordFile = realpathSync(helper.finalReportPath);
  const directory = path.dirname(recordFile);
  if (path.dirname(directory) !== orchDir || !path.basename(directory).startsWith("codex-review-") || path.basename(recordFile) !== "report.json") {
    throw new Error("The finalized review report must be in this program's managed review directory");
  }
  const { report, capabilities } = verifiedFinalReport(helper, recordFile, undefined, undefined, { stopping: true });
  const reads = evidenceArray(capabilities);
  if (reads.some(capability => capability.access !== "read")) throw new Error("Reviewer follow-ups require read-only capabilities");
  const question = readHelperInput(resolveHelperBrief(orchDir, input.brief)).text.trim();
  if (!question) throw new Error("Reviewer follow-up prompt is empty");
  const { createTurnCollector } = await import("../../../skills/cl-sweep/scripts/native-app-server-orchestrator.mjs");
  const worktree = realpathSync(helper.worktree);
  const threadId = helper.workerId;
  const accepted = helper.role === DATABASE_REVIEW_ROLE && !helper.reviewReceipt
    ? await acceptManagedReviewer({ orchDir, helper: helper.name, report: recordFile }, input.runtimeRead) : null;
  const originalReceipt = accepted ? readHelperInput(accepted.receipt).fingerprint : helper.reviewReceipt;
  const original = helper.role === DATABASE_REVIEW_ROLE ? evidenceObject(readEvidence(originalReceipt?.path, originalReceipt)) : null;
  const originalPass = original?.reviewPass && reviewPassFor(worktree, original.reviewPass);
  const location = resolveWorkDir(input.orchDir);
  const candidate = reviewCandidate({ worktree, base: originalPass?.base ?? input.base ?? report.source.head });
  const databaseWarnings = [];
  if (original) {
    if (!candidate.source || !sameSource(original.source, candidate.source) || original.role !== helper.role ||
        original.sessionId !== helper.workerId) {
      databaseWarnings.push("Database follow-up differs from the original role, session or reviewed head");
    }
    const evidence = candidate.database?.reviewFinding;
    const matches = originalPass ? originalPass.databaseEvidence === evidence : original.findings?.some(finding => finding.id === evidence);
    if (!evidence || !matches || candidate.database.problems.length) {
      databaseWarnings.push("Database follow-up evidence differs from the original review (pass --base for a legacy review)");
    }
  }
  databaseWarnings.forEach(warnReview);
  const admission = beginReviewPass({ worktree, program: location.program ? orchDir : undefined,
    approval: input.approval, followUp: true, candidate,
    legacyPrior: { startedAt: Date.parse(helper.acceptedAt ?? helper.finalizedAt) } }, input.admissionDependencies);
  const client = await openClient();
  let collector;
  try {
    const { thread: saved } = await client.request("thread/read", { threadId, includeTurns: false });
    if (!reviewerThreadMatches(saved, threadId, worktree) || !["idle", "notLoaded"].includes(saved.status?.type)) {
      throw new Error("The finalized reviewer thread must be idle in its recorded worktree");
    }
    const config = await reviewerGraphConfig(client, reads, sessionBinding(worktree));
    const { thread } = await client.request("thread/resume", { threadId, cwd: worktree, sandbox: "read-only", approvalPolicy: "never",
      ...(config ? { config } : {}) });
    if (!reviewerThreadMatches(thread, threadId, worktree) || thread.status?.type !== "idle") {
      throw new Error("The finalized reviewer thread must be idle in its recorded worktree");
    }
    collector = createTurnCollector(client, threadId, 10 * 60 * 1000);
    const scope = reads.length ? "Use only these MCP reads: " + reads.map(read => read.name).join(", ") : "Do not call MCP tools.";
    const text = `Answer this follow-up to your completed review. Stay read-only and make no changes. ${scope}\n\n${question}`;
    const { turn } = await client.request("turn/start", { threadId, cwd: worktree, approvalPolicy: "never", sandboxPolicy: { type: "readOnly" },
      input: [{ type: "text", text, text_elements: [] }] });
    if (!turn?.id) throw new Error("App Server did not return a reviewer follow-up turn ID");
    let answer = await collector.wait(turn.id);
    if (!answer.trim()) {
      const completed = await readCodexTurnItems(threadId, turn.id, client);
      if (!reviewerThreadMatches(completed.thread, threadId, worktree)) throw new Error("The follow-up turn belongs to another reviewer checkout");
      answer = completed.items.findLast(item => item.type === "agentMessage" && item.phase === "final_answer")?.text ?? "";
    }
    if (!answer.trim()) throw new Error("Reviewer follow-up returned no final answer");
    const record = path.join(directory, `follow-up-${randomUUID()}.json`);
    const receipt = original && {
      kind: "native-follow-up", role: original.role, runtime: "codex", sessionId: threadId, requestId: turn.id,
      source: original.source, worktree, review: originalReceipt, reviewTurnId: report.completion.turnId,
      databaseEvidence: admission.databaseEvidence, admission: admission.file,
    };
    writeFileSync(record, JSON.stringify({ ...receipt, ...(databaseWarnings.length ? { warnings: databaseWarnings } : {}), threadId, turnId: turn.id, reviewTurnId: report.completion.turnId, question, answer }, null, 2) + "\n",
      { flag: "wx", mode: 0o600 });
    if (receipt && !databaseWarnings.length) recordReviewFollowUp(admission, readHelperInput(record).fingerprint);
    return { threadId, turnId: turn.id, record, answer };
  } finally {
    collector?.close();
    client.close();
  }
}

function reviewerThreadMatches(thread, threadId, worktree) {
  return thread?.id === threadId && typeof thread.cwd === "string" && path.isAbsolute(thread.cwd) && realpathSync(thread.cwd) === worktree;
}
