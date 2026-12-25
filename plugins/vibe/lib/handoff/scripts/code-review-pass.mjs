import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { git, readSessionRecord } from "../../vibe/scripts/session-record.mjs";
import { sameSource, sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { databasePublicationProblems } from "./database-publication.mjs";
import { DATABASE_REVIEW_ROLE } from "./database-change-gate.mjs";
import { REVIEW_ROLES } from "./code-review-roles.mjs";
import { recordedOperatorReply } from "./operator-reply.mjs";

function branchStore(worktree) {
  const branch = git(worktree, ["branch", "--show-current"]);
  if (!branch) return null;
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return { branch, directory: path.join(common, "vibe-code-review", createHash("sha256").update(branch).digest("hex")) };
}

function readRecord(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

/** Publish complete bytes exactly once, including when two launchers race. */
function writeOnce(file, value) {
  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, randomUUID() + ".tmp");
  writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
  try { linkSync(temporary, file); }
  catch (error) { if (error.code === "EEXIST") return false; throw error; }
  finally { rmSync(temporary); }
  return true;
}

const recordPath = (directory, attempt) => path.join(directory, String(attempt), "pass.json");
const outcomePath = file => path.join(path.dirname(file), "outcome.json");

function passes(directory) {
  const found = [];
  for (let attempt = 1; ; attempt++) {
    const file = recordPath(directory, attempt);
    const pass = readRecord(file);
    if (!pass) return found;
    const outcome = readRecord(outcomePath(file));
    found.push({ ...pass, attempt, file, ...outcome });
  }
}

/** Record whether every required reviewer finished with accepted evidence. */
export function finishReviewPass(pass, completedRoles, acceptedRoles = completedRoles) {
  if (!pass.file) return;
  const completed = pass.roles.filter(role => completedRoles.includes(role));
  try {
    writeOnce(outcomePath(pass.file), { status: pass.roles.every(role => acceptedRoles.includes(role)) ? "completed" : "incomplete", completedRoles: completed });
  } catch (error) {
    warnReview("Could not record review pass outcome: " + error.message);
  }
}

/** An exact, scoped question makes a short answer or menu selection sufficient. */
export function reviewApprovalQuestion(branch, number, ticket, followUp = false) {
  const scope = ticket ? `${branch} (${ticket})` : branch;
  const action = followUp ? "same-session reviewer follow-up" : "code review pass";
  return `Ask the operator: Do you explicitly approve ${action} ${number} for ${scope}? 1. Approve this run. 2. Decline. A plain reply is fine.`;
}

// The owning chat supplies the affirmative reply verbatim. The verifier binds it
// to the question and refuses explicit declines, including the offered option.
function candidateApproval(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  const text = value.trim().replace(/^["“”']+|["“”']+$/g, "").trim();
  if (/^\d+[.)]?\s*$/.test(text)) return /^1[.)]?\s*$/.test(text);
  if (/^(?:2[.)]\s*decline\.?|no[.!]?|decline[.!]?|cancel[.!]?|maybe[.!]?|not (?:now|yet|approved)[.!]?)$/i.test(text)) return false;
  return !/^(?:no[, ]+)?(?:please\s+)?(?:do not|don['’]t)\s+(?:run|start|approve|proceed)\b/i.test(text);
}

/** Inspect the candidate without consuming an admission. All candidate diagnostics are advisory here. */
export function reviewCandidate({ worktree, base }, { check = databasePublicationProblems } = {}) {
  const warnings = [];
  let source, target, database;
  try {
    source = sourceIdentity(worktree);
    if (source.diffSha256 !== createHash("sha256").digest("hex")) warnings.push("The review candidate includes uncommitted changes");
    if (base) {
      target = git(worktree, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]);
      database = check({ worktree, base: target, head: source.head });
      warnings.push(...database.problems);
    }
  } catch (error) { warnings.push("Could not inspect review candidate: " + error.message); }
  return { source, target, database, warnings };
}

/** Print a review advisory in the same format for each caller. */
export function warnReview(message) {
  console.warn(`Warning: ${message}`);
}

/** Reserve the next pass on a branch. Only the absence of operator approval for an additional pass can deny admission. */
export function beginReviewPass({ worktree, base, program, approval, followUp = false, team = false, legacyPrior = null, candidate, starter },
  { check, verifyReply = recordedOperatorReply, now = Date.now, warn = warnReview } = {}) {
  let store, recorded, ticket;
  try {
    store = branchStore(worktree);
    if (store) recorded = passes(store.directory);
    ticket = readSessionRecord(worktree)?.ticket;
  } catch (error) { warn("Could not read review history: " + error.message); }
  if (!store || !recorded) {
    warn("Review admission could not record a branch");
    return { warnings: ["Review admission could not record a branch"] };
  }
  const { branch, directory } = store;
  const counted = recorded.filter(pass => pass.status !== "incomplete");
  const previous = counted.at(-1) ?? legacyPrior;
  const number = counted.length + 1;
  const attempt = recorded.length + 1;
  const retry = recorded.findLast(pass => pass.status === "incomplete" && pass.number === number &&
    pass.team === team && pass.followUp === followUp && pass.decision);
  const question = reviewApprovalQuestion(branch, number + (legacyPrior && !counted.length ? 1 : 0),
    typeof ticket === "string" ? ticket : undefined, followUp);
  let decision = retry?.decision ?? null;
  if (previous && !decision) {
    let reply;
    try {
      reply = candidateApproval(approval) && verifyReply(program, approval.trim(), previous.startedAt,
        { worktree, question: question.slice("Ask the operator: ".length) });
    } catch (error) { warn("Could not verify the operator's reply: " + error.message); }
    if (reply) decision = createHash("sha256").update(JSON.stringify([reply.chat, reply.timestamp, reply.text])).digest("hex");
    if (!decision || recorded.some(pass => pass.decision === decision)) throw new Error(question);
  }

  const { source, target, database, warnings } = candidate ?? reviewCandidate({ worktree, base }, { check });
  warnings.forEach(message => warn(message));
  const pass = reviewPass({ branch, number, source, target, startedAt: now(), database, decision, team, followUp, warnings, starter });
  const file = recordPath(directory, attempt);
  try {
    if (writeOnce(file, pass)) return { ...pass, attempt, file };
  } catch (error) {
    warn("Could not record review pass: " + error.message);
    return { ...pass, attempt };
  }
  // A competing launcher now owns this attempt. Re-read its reservation so the
  // same operator reply cannot authorize both attempts.
  return beginReviewPass({ worktree, base, program, approval, followUp, team, legacyPrior, candidate, starter },
    { check, verifyReply, now, warn });
}

function reviewPass({ branch, number, source, target, startedAt, database, decision = null, team = false, followUp = false, warnings = [], starter }) {
  return { branch, number, source, base: target, startedAt, roles: followUp ? [] : [
    ...REVIEW_ROLES, ...(database?.changes.length ? [DATABASE_REVIEW_ROLE] : []),
  ], databaseEvidence: database?.problems.every(problem => database.advisories?.includes(problem)) ? database.reviewFinding ?? null : null, decision, team, followUp, warnings, starter };
}

/** Keep launch evidence per attempt so a pre-turn failure cannot occupy a role's receipt slot. */
function memberPath(pass, role, owner) {
  const key = createHash("sha256").update(role).digest("hex");
  const attempt = owner === undefined ? "" : "." + createHash("sha256").update(owner).digest("hex");
  return path.join(path.dirname(pass.file), key + attempt);
}

function writeReviewMember(pass, role, owner, stage, source, warn) {
  if (!pass.roles?.includes(role)) warn(`${role} is outside the recorded review team`);
  if (!pass.file) return;
  if (pass.source && source && !sameSource(pass.source, source)) warn("The review member source differs from the recorded pass");
  const unmatched = stage === "register" && !reviewMemberRecorded(pass, role, owner);
  if (unmatched) warn("No matching launcher owner was recorded for the review member");
  // Unmatched registrations share the diagnostic record; verified launches own distinct attempts.
  const member = memberPath(pass, role, unmatched ? undefined : owner);
  if (!writeOnce(member + `.${stage}.json`, { owner })) warn(`${role} already has a ${stage} record for pass ${pass.number}`);
}

/** Resolve an explicit earlier incomplete attempt when it still describes the same branch source. */
function selectReviewPass(records, file, source, warn) {
  const latest = records.findLast(record => !record.followUp);
  if (!file || latest?.file === path.resolve(file)) return latest;
  const exact = records.find(record => record.file === path.resolve(file));
  if (exact?.team && exact.status === "incomplete" && source && sameSource(exact.source, source)) return exact;
  warn("The member's pass file differs from the recorded branch pass");
  return latest;
}

/** Record the registered helper against an existing pass, or record the first observed pass. */
export function recordReviewRegistration({ worktree, file, role, owner, source }, { warn = warnReview, now = Date.now } = {}) {
  try {
    const store = branchStore(worktree);
    if (!store) { warn("Review registration could not record a branch"); return null; }
    let pass = selectReviewPass(passes(store.directory), file, source, warn);
    if (!pass) {
      const first = reviewPass({ branch: store.branch, number: 1, source, startedAt: now() });
      const target = recordPath(store.directory, first.number);
      pass = writeOnce(target, first) ? { ...first, file: target } : passes(store.directory).findLast(record => !record.followUp);
    }
    if (!pass) return null;
    writeReviewMember(pass, role, owner, "register", source, warn);
    return pass;
  } catch (error) {
    warn("Could not record review registration: " + error.message);
    return null;
  }
}

/**
 * The latest pass when it reviews this same source and `role` neither started it nor has a record in it.
 * The claim lets one of two racing launches in.
 */
function openPassFor(worktree, role, owner, warn) {
  try {
    const pass = readBranchPasses(worktree).findLast(record => !record.followUp);
    if (!pass?.source || pass.starter === role || !sameSource(pass.source, sourceIdentity(worktree))) return null;
    const member = memberPath(pass, role);
    if (readdirSync(path.dirname(pass.file)).some(name => name.startsWith(path.basename(member)))) return null;
    return writeOnce(member + ".join.json", { owner }) ? pass : null;
  } catch (error) {
    warn("Could not read review membership: " + error.message);
    return null;
  }
}

/** Claim a launch or join a pass its role has not run in. Registration records membership without deciding admission. */
export function claimReviewMember(worktree, file, role, owner, stage = "launch", options = {}, dependencies = {}) {
  const warn = dependencies.warn ?? warnReview;
  if (stage === "register") {
    const { source } = reviewCandidate({ worktree });
    return recordReviewRegistration({ worktree, file, role, owner, source }, dependencies);
  }
  let pass;
  try {
    if (file) {
      pass = selectReviewPass(readBranchPasses(worktree), file, sourceIdentity(worktree), warn);
    }
  } catch (error) { warn("Could not read review membership: " + error.message); }
  const join = () => file ? null : openPassFor(worktree, role, owner, warn);
  pass ??= join();
  try { pass ??= beginReviewPass({ worktree, ...options, starter: role }, dependencies); }
  catch (error) {
    // Another role can have started this pass since the first look.
    pass = join();
    if (!pass) throw error;
  }
  try { writeReviewMember(pass, role, owner, stage, pass.source ? sourceIdentity(worktree) : undefined, warn); }
  catch (error) { warn("Could not record review membership: " + error.message); }
  return pass;
}

function readBranchPasses(worktree) {
  const store = branchStore(worktree);
  return store ? passes(store.directory) : [];
}

/** Read a recorded pass in the current branch's private Git directory. */
export function reviewPassFor(worktree, file) {
  return readBranchPasses(worktree).find(pass => pass.file === file) ?? null;
}

/** List the branch admissions so publication can select a completed team. */
export function branchReviewPasses(worktree) {
  return readBranchPasses(worktree);
}

/** Record the actual output fingerprint of an approved, completed same-session turn. */
export function recordReviewFollowUp(pass, fingerprint) {
  if (!pass?.file || !pass.followUp) return;
  try { writeOnce(path.join(path.dirname(pass.file), "follow-up.json"), fingerprint); }
  catch (error) { warnReview("Could not record the follow-up output: " + error.message); }
}

/** Match follow-up output to the recorded admission in this branch. */
export function reviewFollowUpRecorded(worktree, passFile, fingerprint) {
  const pass = reviewPassFor(worktree, passFile);
  if (!pass?.followUp) return false;
  const saved = readRecord(path.join(path.dirname(pass.file), "follow-up.json"));
  return saved?.path === fingerprint.path && saved.sha256 === fingerprint.sha256;
}

export function reviewMemberRecorded(pass, role, owner) {
  if (typeof owner !== "string") return false;
  return readRecord(memberPath(pass, role, owner) + ".launch.json")?.owner === owner ||
    readRecord(memberPath(pass, role) + ".launch.json")?.owner === owner;
}
