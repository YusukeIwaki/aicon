import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import { EventSink, type OutputMode } from "../events/events.ts";
import {
  findProjectDir, loadProjectManifest, renderWorkflowTemplate,
} from "../manifest/project.ts";
import type { WorkflowDef } from "../manifest/types.ts";
import { resolveAgent } from "../package/resolve.ts";
import { aiconHome, type ResolvedAgent } from "../package/store.ts";
import { executeAgent } from "../session/session.ts";
import { secretValues } from "../trust/env.ts";
import { treeManifestView } from "../team/team.ts";

export type WorkflowStepStatus =
  | "pending" | "awaiting-approval" | "completed" | "failed";
export type WorkflowRunStatus = "running" | "paused" | "completed" | "failed";

export interface WorkflowStepState {
  status: WorkflowStepStatus;
  /** Secret-masked final text (the only body ever persisted, ADR-0009). */
  output?: string;
  exitCode?: number;
  sessionId?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface WorkflowRunState {
  version: 1;
  id: string;
  workflow: string;
  projectDir: string;
  cwd: string;
  definitionHash: string;
  status: WorkflowRunStatus;
  startedAt: string;
  updatedAt: string;
  steps: Record<string, WorkflowStepState>;
}

export interface WorkflowRunOptions {
  output: OutputMode;
  timeoutMs: number | null;
  /** Approve every approval gate without asking. */
  yes: boolean;
  /** Interactive confirmation for approval gates (CLI injects its own). */
  confirm: (question: string) => Promise<boolean>;
  isTty: boolean;
}

export function workflowStateDir(runId: string): string {
  return join(aiconHome(), "workflows", runId);
}

function statePath(runId: string): string {
  return join(workflowStateDir(runId), "state.json");
}

function saveState(state: WorkflowRunState): void {
  state.updatedAt = new Date().toISOString();
  const path = statePath(state.id);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, path);
}

export function loadWorkflowState(runId: string): WorkflowRunState {
  const path = statePath(runId);
  if (!existsSync(path)) {
    throw new AiconError(`workflow run not found: ${runId}`, ExitCode.Usage);
  }
  try {
    return JSON.parse(readFileSync(path, "utf8")) as WorkflowRunState;
  } catch {
    throw new AiconError(`corrupt workflow state: ${path}`, ExitCode.Resolution);
  }
}

/** Hash of the workflow definition + the locked digests it runs against. */
function definitionHash(wf: WorkflowDef, agents: Map<string, ResolvedAgent>): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(wf.steps.map((s) => ({
    id: s.id, agent: s.agent, prompt: s.prompt ?? null,
    needs: s.needs, input: s.input ?? null, approve: s.approve,
  }))) + "\n");
  for (const alias of [...new Set(wf.steps.map((s) => s.agent))].sort()) {
    h.update(`agent:${alias}@${agents.get(alias)!.entry.digest}\n`);
  }
  return `sha256:${h.digest("hex")}`;
}

/** Sequential topological order, declaration order as the tiebreak. */
export function topoOrder(wf: WorkflowDef): string[] {
  const done = new Set<string>();
  const order: string[] = [];
  while (order.length < wf.steps.length) {
    const next = wf.steps.find((s) => !done.has(s.id) && s.needs.every((n) => done.has(n)));
    if (!next) break; // cycles are rejected at parse time
    done.add(next.id);
    order.push(next.id);
  }
  return order;
}

function newRunId(): string {
  return `w-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

function resolveWorkflowAgents(
  projectDir: string,
  wf: WorkflowDef,
): Map<string, ResolvedAgent> {
  const out = new Map<string, ResolvedAgent>();
  for (const alias of new Set(wf.steps.map((s) => s.agent))) {
    out.set(alias, resolveAgent(alias, projectDir));
  }
  return out;
}

async function executeRun(
  state: WorkflowRunState,
  wf: WorkflowDef,
  agents: Map<string, ResolvedAgent>,
  opts: WorkflowRunOptions,
): Promise<number> {
  const secrets = [...new Set(
    [...agents.values()].flatMap((a) => secretValues(treeManifestView(a), process.env)),
  )];
  const sink = new EventSink(opts.output, state.id, secrets);
  const deadline = opts.timeoutMs === null ? null : Date.now() + opts.timeoutMs;
  const byId = new Map(wf.steps.map((s) => [s.id, s]));
  const outputs = new Map<string, string>();
  for (const [id, st] of Object.entries(state.steps)) {
    if (st.status === "completed" && st.output !== undefined) outputs.set(id, st.output);
  }

  const text = (line: string): void => {
    if (opts.output === "text") process.stdout.write(line + "\n");
  };
  sink.emit("workflow.started", { workflow: wf.name, steps: wf.steps.length });
  text(`workflow ${wf.name} (${state.id})`);

  // A failed step is retried on resume; its dependents were never run.
  for (const st of Object.values(state.steps)) {
    if (st.status === "failed") st.status = "pending";
  }
  state.status = "running";
  saveState(state);

  for (const stepId of topoOrder(wf)) {
    const step = byId.get(stepId)!;
    const st = state.steps[stepId]!;
    if (st.status === "completed") continue;

    if (step.approve && !opts.yes) {
      const approved = opts.isTty
        ? await opts.confirm(`Run step "${step.id}" (${step.agent}) of workflow "${wf.name}"?`)
        : false;
      if (!approved) {
        st.status = "awaiting-approval";
        state.status = "paused";
        saveState(state);
        sink.emit("workflow.paused", { workflow: wf.name, step: step.id, reason: "approval" });
        text(`paused: step "${step.id}" awaits approval - resume with: aicon workflow resume ${state.id}`);
        return ExitCode.Ok;
      }
      st.status = "pending";
    }

    if (deadline !== null && Date.now() > deadline) {
      st.status = "failed";
      st.exitCode = ExitCode.Timeout;
      state.status = "failed";
      saveState(state);
      sink.emit("workflow.failed", { workflow: wf.name, step: step.id, error: "workflow deadline exceeded" });
      text(`workflow ${wf.name}: failed (deadline exceeded before step "${step.id}")`);
      return ExitCode.Timeout;
    }

    const childSessionId = `s-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    st.status = "pending";
    st.sessionId = childSessionId;
    st.startedAt = new Date().toISOString();
    saveState(state);
    sink.emit("workflow.step.started", { step: step.id, agent: step.agent, child_session_id: childSessionId });
    text(`==> ${step.id} (${step.agent})`);

    const capture: { text: string; error?: string } = { text: "" };
    const agent = agents.get(step.agent)!;
    let exitCode: number;
    try {
      exitCode = await executeAgent(agent, {
        mode: "headless",
        userPrompt: step.prompt ? renderWorkflowTemplate(step.prompt, outputs) : "",
        inputText: step.input ? renderWorkflowTemplate(step.input, outputs) : undefined,
        output: "text",
        timeoutMs: deadline === null ? null : Math.max(1, deadline - Date.now()),
        cwd: state.cwd,
        sessionId: childSessionId,
        capture,
      });
    } catch (e) {
      exitCode = e instanceof AiconError ? e.exitCode : ExitCode.Runtime;
      capture.error ??= e instanceof Error ? e.message : String(e);
    }
    st.endedAt = new Date().toISOString();
    st.exitCode = exitCode;
    if (exitCode === 0) {
      st.status = "completed";
      st.output = capture.text;
      outputs.set(step.id, capture.text);
      saveState(state);
      sink.emit("workflow.step.completed", { step: step.id, exit_code: exitCode });
      if (capture.text) text(capture.text);
    } else {
      st.status = "failed";
      if (capture.error) st.output = undefined;
      state.status = "failed";
      saveState(state);
      sink.emit("workflow.step.failed", {
        step: step.id, exit_code: exitCode, ...(capture.error ? { error: capture.error } : {}),
      });
      sink.emit("workflow.failed", { workflow: wf.name, step: step.id, exit_code: exitCode });
      text(`workflow ${wf.name}: failed at step "${step.id}" (exit ${exitCode}) - resume with: aicon workflow resume ${state.id}`);
      if (capture.error) process.stderr.write(`aicon: step "${step.id}" failed: ${capture.error}\n`);
      return exitCode;
    }
  }

  state.status = "completed";
  saveState(state);
  sink.emit("workflow.completed", { workflow: wf.name });
  text(`workflow ${wf.name}: completed (${state.id})`);
  return ExitCode.Ok;
}

/** Start a fresh run of a declared workflow. */
export async function runWorkflow(
  cwd: string,
  name: string,
  opts: WorkflowRunOptions,
): Promise<number> {
  const projectDir = findProjectDir(cwd) ?? cwd;
  const project = loadProjectManifest(projectDir);
  const wf = project.workflows.find((w) => w.name === name);
  if (!wf) {
    throw new AiconError(
      `workflow not found in aicon.yml: ${name}`,
      ExitCode.Usage,
    );
  }
  const agents = resolveWorkflowAgents(projectDir, wf);
  const state: WorkflowRunState = {
    version: 1,
    id: newRunId(),
    workflow: wf.name,
    projectDir,
    cwd,
    definitionHash: definitionHash(wf, agents),
    status: "running",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: Object.fromEntries(wf.steps.map((s) => [s.id, { status: "pending" as const }])),
  };
  saveState(state);
  return executeRun(state, wf, agents, opts);
}

/** Resume a paused or failed run; completed steps keep their outputs. */
export async function resumeWorkflow(
  runId: string,
  cwd: string,
  opts: WorkflowRunOptions,
): Promise<number> {
  const state = loadWorkflowState(runId);
  if (state.status === "completed") {
    throw new AiconError(`workflow run already completed: ${runId}`, ExitCode.Usage);
  }
  const project = loadProjectManifest(state.projectDir);
  const wf = project.workflows.find((w) => w.name === state.workflow);
  if (!wf) {
    throw new AiconError(
      `workflow "${state.workflow}" no longer exists in aicon.yml; cannot resume ${runId}`,
      ExitCode.Resolution,
    );
  }
  const agents = resolveWorkflowAgents(state.projectDir, wf);
  if (definitionHash(wf, agents) !== state.definitionHash) {
    throw new AiconError(
      `workflow definition changed since run ${runId} started; refusing to resume against a different definition`,
      ExitCode.Resolution,
    );
  }
  void cwd;
  return executeRun(state, wf, agents, opts);
}
