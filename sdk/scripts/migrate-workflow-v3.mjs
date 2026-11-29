import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { isCurrentMainProjectState } from "../dist/core/storage.js";
import { normalizeAgentOrchestrationTemplate, normalizeDraftAgentOrchestrationTemplate } from "../dist/core/validation.js";
import { validateSessionRef } from "../dist/core/harness-runtime/session-ref.js";
import { projectStateDigest } from "../dist/core/project-state.js";
import { publishProjectStateDocumentView } from "../dist/core/project-state-documents.js";
import { WriterOwner } from "../dist/core/collaboration-state/writer-owner.js";
import { scopedWorkerCapacity } from "../dist/core/scoped-workflow-capacity.js";

const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
function write(file, value) {
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}

export function migrateConfig(file, apply) {
  const document = read(file);
  const entries = document.tasks ?? document.presets ?? [document];
  let changed = 0;
  for (const entry of entries) {
    if (!entry.orchestration) throw new Error("Missing orchestration on " + (entry.id ?? file));
    const normalize = entry.kind === "scienceevolve-saved-research-task" || document.tasks
      ? normalizeDraftAgentOrchestrationTemplate : normalizeAgentOrchestrationTemplate;
    const graph = normalize(entry.orchestration);
    if (entry.orchestration.schemaVersion === 3) continue;
    if (entry.importSource) graph.routes = entry.orchestration.routes;
    entry.orchestration = graph;
    changed++;
  }
  if (apply && changed) write(file, document);
  return changed;
}

function mapSessions(state, history) {
  const owners = new Map(state.orchestration.agents.map(a => [a.name, new Map()]));
  const record = (agent, id, source) => {
    if (!owners.has(agent)) throw new Error("Unknown session owner " + agent);
    if (!id) throw new Error("Missing native session identity for " + agent);
    owners.get(agent).set(id, source);
  };
  const legacyId = ref => ref.harnessId === "codex" ? ref.nativeId : ref.harnessId + ":" + ref.nativeId;
  const refs = state.agentSessions ?? {}, ids = state.agentSessionIds ?? {}, meta = state.agentSessionMeta ?? {};
  for (const archived of state.archivedAgentSessions ?? []) {
    if (!owners.has(archived.agentId)) continue;
    for (const [key, binding] of Object.entries(archived.sessions)) {
      if (binding.session) record(archived.agentId, legacyId(binding.session), "archive " + key);
      if (binding.legacyId) record(archived.agentId, binding.legacyId, "archive " + key);
    }
  }
  for (const key of new Set([...Object.keys(refs), ...Object.keys(ids)])) {
    const agent = key.split("::collaboration:")[0];
    if (refs[key]) {
      if (!validateSessionRef(refs[key]).valid) throw new Error("Invalid SessionRef at " + key);
      record(agent, legacyId(refs[key]), key);
    }
    if (ids[key]) record(agent, ids[key], key);
  }
  for (const {agent, session, threadId, source} of history) {
    if (session) {
      if (!validateSessionRef(session).valid) throw new Error("Invalid historical SessionRef at " + source);
      record(agent, legacyId(session), source);
    } else if (threadId) record(agent, threadId, source);
  }
  const conflicts = [...owners].filter(([, found]) => found.size > 1);
  if (conflicts.length) throw new Error(conflicts.map(([agent, found]) =>
    agent + " has " + found.size + " native sessions (" + [...found.values()].join(", ") + ")").join("; "));
  for (const [agent, found] of owners) {
    if (!found.size) continue;
    const keys = Object.keys(refs).filter(key => key === agent || key.startsWith(agent + "::collaboration:"));
    if (!keys.length) throw new Error(agent + " has session history but no retained SessionRef");
    const ref = refs[keys[0]];
    if (keys.some(key => !isDeepStrictEqual(refs[key], ref))) throw new Error(agent + " has conflicting SessionRef metadata");
    const savedMeta = Object.entries(meta).filter(([key]) => key === agent || key.startsWith(agent + "::collaboration:")).map(([, cursor]) => cursor);
    if (savedMeta.some(item => !isDeepStrictEqual(item, savedMeta[0]))) throw new Error(agent + " has conflicting session cursors");
    for (const key of Object.keys({...ids, ...refs, ...meta})) {
      if (key.startsWith(agent + "::collaboration:")) { delete refs[key]; delete ids[key]; delete meta[key]; }
    }
    refs[agent] = ref; ids[agent] = legacyId(ref);
    if (savedMeta.length) meta[agent] = savedMeta[0];
  }
  state.agentSessions = refs; state.agentSessionIds = ids; state.agentSessionMeta = meta;
}

function migrateProject(db, root, id, apply) {
  const file = path.join(root, "projects", id, "state.json");
  const disk = fs.existsSync(file) && read(file);
  const checkpoint = db?.prepare("SELECT * FROM project_state_documents WHERE project_id=? AND document_name='project.checkpoint'").get(id);
  const state = checkpoint ? JSON.parse(checkpoint.value_json) : disk;
  if (!state || state.id !== id || !state.orchestration) throw new Error("Missing authoritative project checkpoint");
  if (checkpoint && checkpoint.version !== projectStateDigest({projectId: id, name: "project.checkpoint", revision: checkpoint.revision, value: state}))
    throw new Error("Checkpoint digest mismatch");
  const head = db?.prepare("SELECT * FROM project_heads WHERE project_id=?").get(id);
  const graph = head && JSON.parse(db.prepare("SELECT snapshot_json FROM workflow_revisions WHERE project_id=? AND workflow_revision=?").get(id, head.workflow_revision).snapshot_json);
  const publish = (value, revision, version) => publishProjectStateDocumentView(file, { projectId: id, name: "project.checkpoint", value, revision, version });
  if (state.orchestration.schemaVersion === 3) {
    normalizeAgentOrchestrationTemplate(state.orchestration);
    if (!graph || graph.schemaVersion !== 3 || !isDeepStrictEqual(state.orchestration, graph) || state.workflowRevision !== head.workflow_revision)
      throw new Error("Checkpoint disagrees with the v3 SQLite scheduling revision");
    if (apply && checkpoint && disk?.formalState?.version !== checkpoint.version) publish(state, checkpoint.revision, checkpoint.version);
    return 0;
  }
  const history = [], adjustments = new Map();
  for (const event of db?.prepare("SELECT seq,event_type,agent_id,payload_json FROM project_events WHERE project_id=? ORDER BY seq").iterate(id) ?? []) {
    const p = JSON.parse(event.payload_json);
    if (event.event_type === "workflow.adjustment.submitted") adjustments.set(p.submission.requestId, "pending");
    if (event.event_type === "workflow.adjustment.transitioned") adjustments.set(p.transition.requestId, p.transition.status);
    const binding = p.binding ?? p.seed ?? p;
    const session = binding.session ?? binding.oldSession;
    if (session?.nativeId) history.push({agent: binding.agentId ?? event.agent_id, session, source: "sqlite event " + event.seq});
  }
  const log = path.join(path.dirname(file), "events.jsonl");
  if (fs.existsSync(log)) for (const line of fs.readFileSync(log, "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line);
    if (e.type === "agent.completed" && e.agent && e.data?.threadId)
      history.push({agent: e.agent, threadId: e.data.threadId, source: "timeline event " + e.seq});
  }
  mapSessions(state, history);
  if ([...adjustments.values()].some(status => ["pending", "needs_resubmission"].includes(status)))
    throw new Error("Pending workflow adjustment still targets the original scheduling revision");
  if (Object.keys(state.taskSessionRefs ?? {}).length || Object.keys(state.taskSessionIds ?? {}).length)
    throw new Error("Unfinished task-specific native sessions require their original execution owner");
  if (!db || !head || !checkpoint) throw new Error("Missing authoritative SQLite checkpoint or scheduling head; reconstruct the project projection offline");
  if (state.controlProtocol !== "natural-language-tools-v1") throw new Error("Unsupported project control protocol");
  const domain = db.prepare("SELECT scheduler FROM project_state_domains WHERE project_id=?").get(id);
  const scheduler = state.git?.enabled ? "git" : "scoped";
  if (!domain || ![scheduler, "serial"].includes(domain.scheduler)) throw new Error("Missing or incompatible registered scheduler");
  if (state.git?.enabled) {
    const canonical = (agent, directory) => directory === path.join(root, "projects", id, "git-worktrees", "agents", agent);
    for (const execution of db.prepare("SELECT agent_id,worktree_path FROM member_executions WHERE project_id=?").iterate(id))
      if (!canonical(execution.agent_id, execution.worktree_path)) throw new Error("Historical execution checkout for " + execution.agent_id + " requires verified mapping");
    for (const artifact of state.artifacts ?? [])
      if (artifact.gitSource && !canonical(artifact.agent, artifact.gitSource.worktreePath)) throw new Error("Original Git artifact checkout requires verified mapping for " + artifact.agent);
  }
  const next = normalizeAgentOrchestrationTemplate(state.orchestration);
  if (head.workflow_revision !== state.workflowRevision || !isDeepStrictEqual(normalizeAgentOrchestrationTemplate(graph), next))
    throw new Error("Checkpoint graph disagrees with the scheduling revision");
  const terminal = ["completed", "cancelled"].includes(state.status);
  const unstarted = state.status === "queued" && !state.turn && !state.currentAgent && !state.activeInvocationId &&
    !Object.values(state.runCounts ?? {}).some(Boolean) && !state.activeAgentExecution?.startedAt;
  if (!terminal && !unstarted) throw new Error("An unfinished v2 execution requires a verified continuation node and checkout");
  if (state.activeInvocationId || state.pauseRequest || state.pendingMainDecision ||
      db.prepare("SELECT 1 FROM node_runs WHERE project_id=? AND status NOT IN ('completed','cancelled','failed')").get(id))
    throw new Error("Project has an unsettled invocation, node, pause or route decision");
  if (db.prepare("SELECT 1 FROM lane_leases WHERE project_id=?").get(id) || head.frozen ||
    db.prepare("SELECT 1 FROM project_state_documents WHERE project_id=? AND document_name IN ('serial.invocation','invocation.commit') AND value_json!='null'").get(id))
    throw new Error("Project has outstanding execution, commit or recovery ownership");
  if (unstarted && (head.active_node_run_id || db.prepare("SELECT 1 FROM node_runs WHERE project_id=?").get(id)))
    throw new Error("Queued checkpoint already has node execution history");
  if (unstarted) {
    if (state.queuedAgent && state.queuedAgent !== next.input.target) throw new Error("Queued successor differs from the initial node");
    for (const field of ["activeAgentExecution", "queuedAgent", "queueOrder", "queueEnteredAt"]) delete state[field];
    state.phase = state.git.enabled ? state.phase : "collaboration:ready";
  }
  state.orchestration = next;
  state.workflowRevision++;
  if (!isCurrentMainProjectState(state)) throw new Error("Converted checkpoint fails the v3 project loader");
  if (!apply) return 1;
  const ts = new Date().toISOString(), revision = checkpoint.revision + 1;
  const version = projectStateDigest({ projectId: id, name: "project.checkpoint", revision, value: state });
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO workflow_revisions(project_id,workflow_revision,snapshot_json,created_at) VALUES(?,?,?,?)")
      .run(id, state.workflowRevision, JSON.stringify(next), ts);
    if (domain.scheduler !== scheduler) {
      if (domain.scheduler !== "serial") throw new Error("Unexpected prior scheduler " + domain.scheduler);
      const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='project_state_domains_no_update'").get();
      db.exec("DROP TRIGGER project_state_domains_no_update");
      db.prepare("UPDATE project_state_domains SET scheduler=? WHERE project_id=?").run(scheduler, id);
      db.exec(trigger.sql);
    }
    db.prepare("UPDATE project_state_documents SET revision=?,version=?,value_json=?,updated_at=? WHERE project_id=? AND document_name='project.checkpoint'")
      .run(revision, version, JSON.stringify(state), ts, id);
    db.prepare("UPDATE lane_capacity SET capacity=? WHERE project_id=? AND lane='worker'").run(scopedWorkerCapacity(next.scopedWorkflow), id);
    db.prepare("INSERT INTO project_events(project_id,seq,event_id,request_id,workflow_revision,occurred_at,event_type,payload_json) VALUES(?,?,?,?,?,?,?,?)")
      .run(id, head.next_event_seq, "evt_" + randomUUID(), "workflow-v3-migration", state.workflowRevision, ts, "workflow.migrated",
        JSON.stringify({ previousRevision: head.workflow_revision, checkpointVersion: version, scheduler }));
    db.prepare("UPDATE project_heads SET workflow_revision=?,revision=revision+1,next_event_seq=next_event_seq+1,updated_at=? WHERE project_id=?")
      .run(state.workflowRevision, ts, id);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  publish(state, revision, version);
  return 1;
}

export function migrateDirectory(root, apply) {
  root = fs.realpathSync(root);
  if (!fs.statSync(root).isDirectory()) throw new Error("Expected a data directory");
  const reports = [];
  const run = (id, task) => {
    try { reports.push({id, changed: task()}); }
    catch (error) { reports.push({id, error: error.message}); }
  };
  const registration = path.join(root, "project-state-source.json");
  const registered = fs.existsSync(registration) ? read(registration) : undefined;
  if (registered && (registered.protocol !== "project-state-v1" || registered.kind !== "sqlite" ||
      typeof registered.databasePath !== "string" || !path.isAbsolute(registered.databasePath)))
    throw new Error("Invalid project-state-source.json");
  const database = registered?.databasePath ?? path.join(root, "collaboration-state.sqlite");
  if (registered && !fs.existsSync(database)) throw new Error("Registered SQLite database is missing");
  const owner = apply && fs.existsSync(database) ? WriterOwner.open(database) : undefined;
  let db;
  try {
    if (fs.existsSync(database)) db = new DatabaseSync(database, {readOnly: !apply});
    for (const name of ["saved-research-tasks.json", "agent-config-presets.json"]) {
      const file = path.join(root, name);
      if (fs.existsSync(file)) run(name, () => migrateConfig(file, apply));
    }
    const projects = path.join(root, "projects");
    const ids = new Set(fs.existsSync(projects) ? fs.readdirSync(projects).filter(name => /^prj_[a-f0-9]{32}$/.test(name)) : []);
    for (const row of db?.prepare("SELECT project_id FROM project_heads").iterate() ?? []) ids.add(row.project_id);
    for (const id of ids) run(id, () => migrateProject(db, root, id, apply));
    return reports;
  } finally { db?.close(); owner?.close(); }
}

if (import.meta.main) {
  const [target, flag, ...extra] = process.argv.slice(2);
  if (!target || (flag && flag !== "--apply") || extra.length) throw new Error("Usage: migrate-workflow-v3.mjs <offline-data-directory | template.json> [--apply]");
  const reports = fs.statSync(target).isDirectory() ? migrateDirectory(target, Boolean(flag)) : [{ id: target, changed: migrateConfig(target, Boolean(flag)) }];
  console.log(JSON.stringify(reports, null, 2));
  if (reports.some(row => row.error)) process.exitCode = 1;
}
