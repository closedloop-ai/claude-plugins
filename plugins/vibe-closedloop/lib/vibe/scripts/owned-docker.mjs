import { buildsComposeImages } from "./docker-disk-admission.mjs";
import { capturedJson } from "./captured-json.mjs";
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readProcessIdentity } from '../../../shared/process-identity.mjs';
import { dockerResult, dockerRun, e2eLockDir, markPending, OWNERSHIP_VERSION as VERSION, refreshMarker, regularJson,
  writeAtomic } from './owned-state.mjs';
import { assertOwnedRunStateContents, pruneOwnedBuilder, recordBuiltTags, removeOwnedRunState, verifiedBuilder,
  verifyOwnedRunState } from './owned-builder.mjs';

/** Reserve private service tags; only the child shim's selected waves can create them. */
export function plannedLocalTags(docker, project, worktree, command, args = [], env = process.env) {
  if (!buildsComposeImages(command, args)) return [];
  const composeArgs = ["compose", "-p", project, "-f", path.join(worktree, "e2e", "compose.yml")];
  const ghcr = env.E2E_GHCR_CONTENT_IMAGES === "1";
  if (ghcr) composeArgs.push("-f", path.join(worktree, "e2e", "compose.ghcr.yml"));
  composeArgs.push("--profile", "*", "config", "--format", "json");
  const result = spawnSync(docker, composeArgs, { encoding: "utf8", timeout: 30_000, env });
  if (result.error || result.status !== 0) throw new Error("Could not resolve local E2E build tags.");
  const services = capturedJson(result.stdout).services;
  if (!services || typeof services !== "object") throw new Error("Resolved Compose services are missing.");
  return Object.entries(services).filter(([, service]) => service.build)
    .map(([name]) => project + "-" + name);
}

const DOCKER_KINDS = Object.freeze([
  { key: "containers", noun: "container", list: ["container", "ls", "-aq", "--no-trunc"], remove: ["container", "rm", "-f"] },
  { key: "volumes", noun: "volume", list: ["volume", "ls", "-q"], remove: ["volume", "rm"] },
  { key: "networks", noun: "network", list: ["network", "ls", "--no-trunc", "-q"], remove: ["network", "rm"] },
]);

function dockerRunner(args) {
  return spawnSync(process.env.VIBE_E2E_DOCKER || "docker", args, { encoding: "utf8", timeout: 30_000 });
}

function dockerOutput(args, run, { missing = false } = {}) {
  const result = run(args);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const message = String(result.stderr ?? "").trim();
    const id = args.at(-1);
    const notFound = {
      container: `Error response from daemon: No such container: ${id}`,
      volume: `Error response from daemon: get ${id}: no such volume`,
      network: `Error response from daemon: network ${id} not found`,
    }[args[0]];
    if (missing && result.status === 1 && message === notFound) return null;
    throw new Error(`Docker ${args[0]} ${args[1]} failed: ${String(result.stderr ?? "").trim()}`);
  }
  return String(result.stdout ?? "").trim();
}

function resourceWitness(kind, id, run) {
  if (kind.key === "containers" && !/^[a-f0-9]{64}$/.test(id)) throw new Error("Docker container needs a full container ID.");
  const raw = dockerOutput([kind.noun, "inspect", id], run, { missing: true });
  if (raw === null) return null;
  const parsed = capturedJson(raw);
  const value = Array.isArray(parsed) ? parsed[0] : null;
  const labels = kind.key === "containers" ? value?.Config?.Labels : value?.Labels;
  const created = value?.Created ?? value?.CreatedAt;
  const identity = kind.key === "volumes" ? value?.Name : value?.Id;
  if (identity !== id) throw new Error(`Docker ${kind.noun} ${id} resolved ID changed identity.`);
  if (typeof created !== "string" || !Number.isFinite(Date.parse(created))) {
    throw new Error(`Docker ${kind.noun} ${id} has no parseable creation witness.`);
  }
  const project = labels?.["com.docker.compose.project"];
  if (typeof project !== "string" || !project) throw new Error(`Docker ${kind.noun} ${id} has no project ownership label.`);
  const ownerToken = labels?.["vibe.owner-token"];
  return { id: identity, created, project, ...(typeof ownerToken === "string" ? { ownerToken } : {}) };
}

/** Capture exact Docker identities, including stopped containers, before later cleanup. */
export function captureOwnedDockerResources({ project = null, containers, volumes, networks }, { run = dockerRunner } = {}) {
  if (project !== null && !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project)) throw new Error("Invalid recorded Compose project.");
  const record = { project, containers: [], volumes: [], networks: [] };
  for (const kind of DOCKER_KINDS) {
    const ids = { containers, volumes, networks }[kind.key] ?? (project
      ? dockerOutput([...kind.list, "--filter", `label=com.docker.compose.project=${project}`], run).split("\n").filter(Boolean)
      : []);
    for (const id of ids) {
      const witness = resourceWitness(kind, id, run);
      if (!witness || (project && witness.project !== project)) throw new Error(`Docker ${kind.noun} ${id} is not in the recorded project.`);
      record[kind.key].push(witness);
    }
  }
  return record;
}

/** Remove only resources whose exact ID, creation witness and project still match the record. */
export function removeOwnedDockerResources(record, { run = dockerRunner } = {}) {
  const targets = [];
  if (record?.project) {
    const currentProject = captureOwnedDockerResources({ project: record.project }, { run });
    for (const kind of DOCKER_KINDS) {
      const recorded = new Set((record[kind.key] ?? []).map((entry) => entry.id));
      if (currentProject[kind.key].some((entry) => !recorded.has(entry.id))) {
        throw new Error(`Docker ${kind.noun} in the project was not recorded; cleanup refused.`);
      }
    }
  }
  for (const kind of DOCKER_KINDS) {
    for (const saved of record?.[kind.key] ?? []) {
      if (!saved?.id || typeof saved?.created !== "string" || !Number.isFinite(Date.parse(saved.created))
        || typeof saved?.project !== "string" || !saved.project) {
        throw new Error(`Unrecorded Docker ${kind.noun} has no exact creation witness and project ownership.`);
      }
      const current = resourceWitness(kind, saved.id, run);
      if (current && (current.id !== saved.id || current.created !== saved.created || current.project !== saved.project
        || (record.project && current.project !== record.project)
        || (saved.ownerToken && current.ownerToken !== saved.ownerToken))) {
        throw new Error(`Docker ${kind.noun} ${saved.id} changed identity; left alone.`);
      }
      if (current) targets.push({ kind, saved });
    }
  }
  for (const { kind, saved } of targets) {
    dockerOutput([...kind.remove, saved.id], run);
    if (resourceWitness(kind, saved.id, run)) throw new Error(`Docker ${kind.noun} ${saved.id} remains after cleanup.`);
  }
  return { removed: targets.map(({ kind, saved }) => ({ kind: kind.noun, id: saved.id })) };
}


function sameImageTag(saved, actual) {
  const normalized = saved.includes(':') && saved.lastIndexOf(':') > saved.lastIndexOf('/') ? saved : saved + ':latest';
  return actual === saved || actual === normalized;
}

function imageWitness(tag, run) {
  const result = run(['image', 'inspect', tag]);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const failure = String(result.stderr ?? '').trim();
    const missing = 'Error response from daemon: No such image: ';
    if (result.status === 1 && failure.startsWith(missing) && sameImageTag(tag, failure.slice(missing.length))) return null;
    throw new Error(`Docker image inspect failed: ${failure}`);
  }
  const image = capturedJson(String(result.stdout ?? ''))[0];
  if (!/^sha256:[a-f0-9]{64}$/i.test(image?.Id ?? '') || !Number.isFinite(Date.parse(image?.Created ?? ''))
    || !Array.isArray(image.RepoTags) || !image.RepoTags.some((value) => sameImageTag(tag, value))) {
    throw new Error('Image tag has no exact ID, creation or tag witness');
  }
  return { tag, id: image.Id, created: image.Created, tags: image.RepoTags };
}

function projectImageTags(project, run) {
  const raw = dockerResult(['image', 'ls', '--filter', `reference=${project}-*`, '--format', '{{.Repository}}:{{.Tag}}'], run);
  const listed = [...new Set(raw.split('\n').filter(Boolean))];
  if (listed.some((tag) => !tag.startsWith(project + '-') || !tag.endsWith(':latest'))) {
    throw new Error('Docker returned an image outside the recorded project tag namespace');
  }
  return listed.map((tag) => tag.slice(0, -':latest'.length));
}

function projectResources(project, run) {
  return captureOwnedDockerResources({ project }, { run });
}

function projectHasRunningContainers(resources, run) {
  for (const witness of resources.containers) {
    const value = capturedJson(dockerResult(['container', 'inspect', witness.id], run))[0];
    if (typeof value?.State?.Running !== 'boolean' || value.State.Running) {
      throw new Error('E2E project container is running or has unreadable state');
    }
  }
}

function resourceCount(resources) {
  return resources.containers.length + resources.volumes.length + resources.networks.length;
}

/** Reserve an empty full-token Compose project and absent exact local tags before launching a creator. */
export function reserveGeneratedE2E({ token, project, owner, startedAt, plannedTags = [], discoverImages = false, file },
  { run = dockerRun, home } = {}) {
  if (!/^[a-f0-9]{32}$/i.test(token ?? '') || project !== `vibe-e2e-${token}`
    || !Number.isFinite(Date.parse(startedAt ?? '')) || !owner?.identity
    || typeof owner.token !== 'string' || owner.token.replace(/-/g, '') !== token || !file) {
    throw new Error('Generated E2E reservation needs a full random project, owner and creation time');
  }
  if (new Set(plannedTags).size !== plannedTags.length
    || plannedTags.some((tag) => !tag.startsWith(project + '-'))) {
    throw new Error('Only distinct private project image tags may be reserved');
  }
  if (resourceCount(projectResources(project, run))) throw new Error('Generated Compose project is not empty before launch');
  for (const tag of plannedTags) if (imageWitness(tag, run)) throw new Error(`Planned image tag already exists: ${tag}`);
  const record = { version: VERSION, kind: 'e2e', state: 'reserved', token, project, owner, startedAt,
    plannedTags, discoverImages, absentAtReservation: true, launchPending: false, images: [], file };
  if (home) markPending(home);
  writeAtomic(file, record);
  if (home) refreshMarker(home);
  return record;
}

/** Persist the spawned command's birth identity before it can outlive the wrapper. */
export function recordE2EChild(record, pid) {
  if (record?.kind !== 'e2e' || !Number.isSafeInteger(pid) || pid <= 1) throw new Error('E2E child PID is unreadable');
  const identity = readProcessIdentity(pid);
  if (!identity) throw new Error('E2E child birth identity is unreadable');
  record.child = { pid, pgid: pid, identity, startedAt: new Date().toISOString() };
  if (record.file) writeAtomic(record.file, record);
  return record.child;
}

function defaultChildAlive(child) {
  if (!child) return false;
  if (child.pgid !== undefined) {
    if (!Number.isSafeInteger(child.pgid) || child.pgid <= 1) return true;
    // The gate and every non-detached descendant share this isolated group.
    // A reused group ID may delay cleanup, but can never authorize deletion.
    try { process.kill(-child.pgid, 0); return true; }
    catch (error) { if (error?.code === 'EPERM') return true; if (error?.code !== 'ESRCH') return true; }
  }
  const identity = readProcessIdentity(child.pid);
  if (identity) return !child.identity || identity === child.identity;
  try { process.kill(child.pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function inspectContainersForImage(image, project, run) {
  const ids = dockerResult(['container', 'ls', '-aq', '--no-trunc', '--filter', `ancestor=${image.id}`], run)
    .split('\n').filter(Boolean);
  for (const id of ids) {
    const raw = dockerResult(['container', 'inspect', id], run);
    const container = capturedJson(raw)[0];
    if (container?.Image !== image.id) continue;
    if (container.Config?.Labels?.['com.docker.compose.project'] !== project || container.State?.Running === true) {
      throw new Error(`Image ${image.tag} is referenced by a foreign or live container`);
    }
  }
}

/** Give each Docker command no more than the cleanup's remaining time. */
function deadlineRun(run, deadline, clock) {
  return (args) => {
    const remaining = deadline - clock();
    if (remaining <= 0) throw new Error('cleanup deadline reached before Docker command');
    return run(args, { timeoutMs: Math.min(30_000, remaining) });
  };
}

/** Remove one observed tag only while its ID, creation time and caller's container checks still hold. */
function removeWitnessedTag(image, run, checkContainers) {
  const still = imageWitness(image.tag, run);
  if (!still) return false;
  if (still.id !== image.id || still.created !== image.created) throw new Error('Image tag changed during cleanup');
  checkContainers(still);
  dockerResult(['image', 'rm', image.tag], run);
  if (imageWitness(image.tag, run)) throw new Error('Owned image tag remains after cleanup');
  return true;
}

/** A run still going on: the sweep reports nothing about it, because its record goes when it ends. */
const liveRun = (message) => Object.assign(new Error(message), { temporary: true });

/** Reconcile reserved project resources and exact built tags; partial retries stay idempotent. */
export function reconcileGeneratedE2E(record, { run = dockerRun, ownerAlive = () => false, childAlive = defaultChildAlive,
  lockHeld = () => false,
  allowCurrentOwner = false, pruneBuilder = true, home, deadline = Infinity, clock = Date.now } = {}) {
  run = deadlineRun(run, deadline, clock);
  if (record?.version !== VERSION || record.kind !== 'e2e' || !/^[a-f0-9]{32}$/i.test(record.token ?? '')
    || record.project !== `vibe-e2e-${record.token}` || record.absentAtReservation !== true
    || !Number.isFinite(Date.parse(record.startedAt ?? '')) || !record.owner?.identity
    || !Array.isArray(record.plannedTags) || typeof record.launchPending !== 'boolean'
    || ![true, false, undefined].includes(record.discoverImages)) {
    throw new Error('Legacy E2E reservation has no exact ownership proof');
  }
  if (record.state === 'complete') return { removed: [] };
  if (!allowCurrentOwner && (ownerAlive(record.owner) || lockHeld(record.owner))) throw liveRun('Live E2E owner or lock retains resources');
  if (record.launchPending && !record.child) {
    // No release file could have been written before the birth witness. A
    // stranded gate times out without starting the command.
    if (!record.file || existsSync(path.join(path.dirname(record.file), `e2e-gate-${record.token}.ready`))) {
      throw new Error('E2E launch handshake is unproved');
    }
  }
  if (childAlive(record.child)) throw liveRun('Live E2E command tree retains resources');
  const current = projectResources(record.project, run);
  projectHasRunningContainers(current, run);
  // The full random project, absent at reservation, labels only this launch's resources; the engine's Created comes
  // from another clock than startedAt and can read earlier than the launch that made the resource.
  for (const kind of ['containers', 'volumes', 'networks']) {
    for (const witness of current[kind]) {
      if (witness.project !== record.project) throw new Error('Docker resource lacks the reserved project label');
    }
  }
  if (record.resources) {
    for (const kind of ['containers', 'volumes', 'networks']) {
      const saved = new Map((record.resources[kind] ?? []).map((value) => [value.id, value]));
      for (const witness of current[kind]) {
        const previous = saved.get(witness.id);
        if (!previous || previous.created !== witness.created || previous.project !== witness.project) {
          throw new Error('Docker project gained an unrecorded or changed witness');
        }
      }
    }
  }
  const images = [];
  if (record.builder?.builtTagsFile) recordBuiltTags(record);
  const isPrivateTag = (tag) => typeof tag === 'string' && tag.startsWith(record.project + '-')
    && /^[a-z0-9][a-z0-9_-]*$/.test(tag.slice(record.project.length + 1));
  const candidateTags = [...new Set([...record.plannedTags,
    ...(record.discoverImages ? projectImageTags(record.project, run) : [])])];
  for (const tag of candidateTags) {
    const currentImage = imageWitness(tag, run);
    if (!currentImage) continue;
    // Compose up can implicitly build a reserved project-private service tag.
    // The full random project and pre-launch absence are the capability;
    // successful explicit build waves still add stronger ID/Created witnesses.
    if (!isPrivateTag(tag)) throw new Error('Image tag is outside the reserved private project');
    const previous = record.images?.find((image) => image.tag === tag);
    if (previous && (previous.id !== currentImage.id || previous.created !== currentImage.created)) {
      throw new Error('Image tag changed ID or creation witness');
    }
    const built = record.observedImages?.find((image) => image.tag === tag);
    if (built && (built.id !== currentImage.id || built.created !== currentImage.created)) {
      throw new Error('Built image tag changed its wave witness');
    }
    // BuildKit can keep the cached image's creation time. Only a matching
    // successful build witness can establish ownership of an older image.
    if (built?.success !== true && Date.parse(currentImage.created) <= Date.parse(record.startedAt)) {
      throw new Error('Image tag predates the reservation');
    }
    for (const other of currentImage.tags) {
      const owned = candidateTags.find((candidate) => sameImageTag(candidate, other));
      if (!owned || !isPrivateTag(owned)) throw new Error('Image is retagged or shared');
      const peer = imageWitness(owned, run);
      if (!peer || peer.id !== currentImage.id || peer.created !== currentImage.created) {
        throw new Error('Owned image pair has differing witnesses');
      }
      const peerBuilt = record.observedImages?.find((image) => image.tag === owned);
      if (peerBuilt && (peerBuilt.id !== peer.id || peerBuilt.created !== peer.created)) {
        throw new Error('Owned image pair changed its wave witness');
      }
    }
    inspectContainersForImage(currentImage, record.project, run);
    images.push(currentImage);
  }
  if (record.builder) verifiedBuilder(record, run);
  if (record.runState) verifyOwnedRunState(record);
  // Freeze the complete discovery before deleting anything. The existing
  // removal primitive re-lists the project and refuses additions after freeze.
  record.resources ??= current;
  record.images = images;
  record.state = 'cleaning';
  if (record.file) writeAtomic(record.file, record);
  const removed = removeOwnedDockerResources(record.resources, { run }).removed;
  record.cleanupStage = 'resources';
  if (record.file) writeAtomic(record.file, record);
  for (const image of images) {
    if (removeWitnessedTag(image, run, (still) => inspectContainersForImage(still, record.project, run))) {
      removed.push({ kind: 'image-tag', id: image.tag });
    }
  }
  record.cleanupStage = 'tags';
  if (record.file) writeAtomic(record.file, record);
  if (pruneBuilder && record.builder) pruneOwnedBuilder(record, run);
  record.cleanupStage = 'builder-cache';
  if (record.file) writeAtomic(record.file, record);
  removeOwnedRunState(record);
  record.cleanupStage = 'run-state';
  if (record.file) writeAtomic(record.file, record);
  if (record.file) rmSync(path.join(path.dirname(record.file), `e2e-gate-${record.token}.ready`), { force: true });
  record.state = 'complete';
  if (record.file) rmSync(record.file, { force: true });
  if (home) refreshMarker(home);
  return { removed };
}

/** Whether `file` exists; only ENOENT means it does not, and any other error is thrown. */
function present(file) {
  try { lstatSync(file); return true; }
  catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

/** The image tags an orphan run-state recorded: its build observations and its Compose image overlay. */
function orphanRecordedTags(root, project) {
  const tags = new Set();
  const observations = path.join(root, 'built-tags.jsonl');
  if (present(observations)) {
    for (const row of readFileSync(observations, 'utf8').split('\n').filter(Boolean)) tags.add(capturedJson(row)?.tag);
  }
  const overlay = path.join(root, 'owned-images.json');
  if (present(overlay)) {
    for (const service of Object.values(regularJson(overlay)?.services ?? {})) tags.add(service?.image);
  }
  for (const tag of tags) {
    if (typeof tag !== 'string' || !new RegExp(`^${project}-[a-z0-9][a-z0-9_.-]*(?::latest)?$`).test(tag)) {
      throw new Error('run-state records a tag outside the run');
    }
  }
  return [...tags];
}

/**
 * Reclaim a run-state directory no cleanup record owns: remove only the image tags it recorded, once no lock, command
 * record, gate or project container keeps the run and no container uses the image, then the directory itself.
 */
export function reclaimOrphanRunState({ token, path: root }, { run = dockerRun, home, deadline = Infinity, clock = Date.now } = {}) {
  run = deadlineRun(run, deadline, clock);
  if (!/^[a-f0-9]{32}$/.test(token)) throw new Error('run-state name is not a run token');
  const stat = lstatSync(root);
  const record = { token, runState: { path: root, dev: stat.dev, ino: stat.ino } };
  verifyOwnedRunState(record);
  assertOwnedRunStateContents(root);
  const project = `vibe-e2e-${token}`;
  const owner = [token.slice(0, 8), token.slice(8, 12), token.slice(12, 16), token.slice(16, 20), token.slice(20)].join('-');
  const locks = path.dirname(e2eLockDir(home));
  let holder = null;
  try { holder = regularJson(path.join(e2eLockDir(home), 'owner.json')); }
  catch (error) { if (error?.code !== 'ENOENT') throw new Error(`the e2e lock cannot be read: ${error.message}`); }
  if (holder?.token === owner || present(path.join(locks, `e2e-command-${owner}.json`))
    || present(path.join(locks, `e2e-gate-${token}.ready`))) throw new Error('run is still live');
  const containers = (filter) => dockerResult(['container', 'ls', '-aq', '--no-trunc', '--filter', filter], run);
  const checkContainers = (image) => {
    if (containers(`ancestor=${image.id}`)) throw new Error(`Image ${image.tag} is used by a container`);
  };
  if (containers(`label=com.docker.compose.project=${project}`)) throw new Error("a container of the run's project remains");
  const tags = orphanRecordedTags(root, project);
  // Check every recorded image before removing any, so a refusal leaves the run whole.
  const images = [];
  for (const tag of tags) {
    const image = imageWitness(tag, run);
    if (!image) continue;
    if (image.tags.some((other) => !other.startsWith(project + '-'))) throw new Error(`Image ${tag} carries a tag outside the run`);
    checkContainers(image);
    images.push(image);
  }
  const removed = [];
  for (const image of images) {
    if (removeWitnessedTag(image, run, checkContainers)) removed.push(image.tag);
  }
  removeOwnedRunState(record);
  removed.push(root);
  return { removed };
}
