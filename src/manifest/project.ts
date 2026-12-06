import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import type { ProjectAgent, ProjectManifest, WorkflowDef, WorkflowStep } from "./types.ts";

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

function err(line: number, message: string): AiconError {
  return new AiconError(`aicon.yml:${line}: ${message}`, ExitCode.Usage);
}

interface PendingStep {
  id?: string;
  agent?: string;
  prompt?: string;
  needs?: string[];
  input?: string;
  approve?: boolean;
  line: number;
  seen: Set<string>;
}

function parseNeeds(value: string, line: number): string[] {
  if (value === "") throw err(line, `"needs" must not be empty (omit it instead)`);
  let parts: string[];
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw err(line, `"needs" list must end with "]"`);
    const inner = value.slice(1, -1).trim();
    parts = inner === "" ? [] : inner.split(",").map((p) => p.trim());
  } else {
    parts = [value];
  }
  for (const p of parts) {
    if (!NAME_RE.test(p)) throw err(line, `invalid step id in "needs": ${p}`);
  }
  return parts;
}

/**
 * Minimal parser for the fixed aicon.yml shape (spec section 04; workflows
 * added by ADR-0009 step 1):
 *
 *   version: 1
 *   agents:
 *     <alias>:
 *       from: <ref>
 *       instruction: <path>   # optional
 *   workflows:
 *     <name>:
 *       steps:
 *         - id: <step-id>
 *           agent: <alias>
 *           prompt: <text>          # optional
 *           needs: [<step-id>, ...] # optional (or a single id)
 *           input: <template>       # optional
 *           approve: true           # optional, default false
 *
 * Unknown keys are errors. A general YAML engine is intentionally not used:
 * the schema is fixed and small, and strictness is a feature here.
 */
export function parseProjectManifest(text: string, dir: string): ProjectManifest {
  const lines = text.split(/\r\n|\r|\n/);
  let version: number | undefined;
  const agents: ProjectAgent[] = [];
  const aliasSeen = new Set<string>();
  const workflows: WorkflowDef[] = [];
  const workflowSeen = new Set<string>();
  let section: "agents" | "workflows" | null = null;
  let currentAgent: { alias: string; from?: string; instruction?: string; line: number } | undefined;
  let currentWorkflow: { name: string; line: number; steps: WorkflowStep[]; stepSeen: Set<string>; inSteps: boolean } | undefined;
  let currentStep: PendingStep | undefined;

  const flushAgent = () => {
    if (!currentAgent) return;
    if (!currentAgent.from) {
      throw err(currentAgent.line, `agent "${currentAgent.alias}" is missing "from"`);
    }
    agents.push({ alias: currentAgent.alias, from: currentAgent.from, instruction: currentAgent.instruction });
    currentAgent = undefined;
  };

  const flushStep = () => {
    if (!currentStep || !currentWorkflow) return;
    if (!currentStep.id) throw err(currentStep.line, `workflow step is missing "id"`);
    if (!currentStep.agent) throw err(currentStep.line, `workflow step "${currentStep.id}" is missing "agent"`);
    currentWorkflow.steps.push({
      id: currentStep.id,
      agent: currentStep.agent,
      prompt: currentStep.prompt,
      needs: currentStep.needs ?? [],
      input: currentStep.input,
      approve: currentStep.approve ?? false,
      line: currentStep.line,
    });
    currentStep = undefined;
  };

  const flushWorkflow = () => {
    if (!currentWorkflow) return;
    flushStep();
    if (currentWorkflow.steps.length === 0) {
      throw err(currentWorkflow.line, `workflow "${currentWorkflow.name}" has no steps`);
    }
    workflows.push({ name: currentWorkflow.name, steps: currentWorkflow.steps, line: currentWorkflow.line });
    currentWorkflow = undefined;
  };

  const flushAll = () => {
    flushAgent();
    flushWorkflow();
  };

  const stepField = (key: string, value: string, line: number) => {
    const step = currentStep!;
    if (step.seen.has(key)) throw err(line, `duplicate "${key}"`);
    step.seen.add(key);
    switch (key) {
      case "id": {
        if (!NAME_RE.test(value)) throw err(line, `invalid step id: ${value}`);
        if (currentWorkflow!.stepSeen.has(value)) throw err(line, `duplicate step id: ${value}`);
        currentWorkflow!.stepSeen.add(value);
        step.id = value;
        break;
      }
      case "agent":
        if (value === "") throw err(line, `"agent" must not be empty`);
        step.agent = value;
        break;
      case "prompt":
        if (value === "") throw err(line, `"prompt" must not be empty`);
        step.prompt = value;
        break;
      case "needs":
        step.needs = parseNeeds(value, line);
        break;
      case "input":
        if (value === "") throw err(line, `"input" must not be empty`);
        step.input = value;
        break;
      case "approve":
        if (value !== "true" && value !== "false") throw err(line, `"approve" must be true or false`);
        step.approve = value === "true";
        break;
      default:
        throw err(line, `unknown key: ${key}`);
    }
  };

  lines.forEach((raw, i) => {
    const line = i + 1;
    if (raw.includes("\t")) throw err(line, "tabs are not supported");
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const indent = raw.length - raw.trimStart().length;

    const isDash = trimmed.startsWith("- ");
    const content = isDash ? trimmed.slice(2).trim() : trimmed;
    const colon = content.indexOf(":");
    if (colon === -1) throw err(line, `expected "key: value"`);
    const key = content.slice(0, colon).trim();
    const value = content.slice(colon + 1).trim().replace(/^["']|["']$/g, "");

    if (indent === 0 && !isDash) {
      flushAll();
      section = null;
      if (key === "version") {
        if (value !== "1") throw err(line, `unsupported version: ${value}`);
        version = 1;
      } else if (key === "agents" || key === "workflows") {
        if (value !== "") throw err(line, `"${key}" must be a mapping`);
        section = key;
      } else {
        throw err(line, `unknown key: ${key}`);
      }
    } else if (indent === 2 && !isDash && section === "agents") {
      flushAgent();
      if (!NAME_RE.test(key)) throw err(line, `invalid agent alias: ${key}`);
      if (aliasSeen.has(key)) throw err(line, `duplicate agent alias: ${key}`);
      aliasSeen.add(key);
      if (value !== "") throw err(line, `agent "${key}" must be a mapping`);
      currentAgent = { alias: key, line };
    } else if (indent === 2 && !isDash && section === "workflows") {
      flushWorkflow();
      if (!NAME_RE.test(key)) throw err(line, `invalid workflow name: ${key}`);
      if (workflowSeen.has(key)) throw err(line, `duplicate workflow: ${key}`);
      workflowSeen.add(key);
      if (value !== "") throw err(line, `workflow "${key}" must be a mapping`);
      currentWorkflow = { name: key, line, steps: [], stepSeen: new Set(), inSteps: false };
    } else if (indent === 4 && !isDash && currentAgent) {
      if (key === "from") {
        if (currentAgent.from !== undefined) throw err(line, `duplicate "from"`);
        if (value === "") throw err(line, `"from" must not be empty`);
        currentAgent.from = value;
      } else if (key === "instruction") {
        if (currentAgent.instruction !== undefined) throw err(line, `duplicate "instruction"`);
        if (value === "" || value.startsWith("/")) {
          throw err(line, `"instruction" must be a relative path`);
        }
        currentAgent.instruction = value;
      } else {
        throw err(line, `unknown key: ${key}`);
      }
    } else if (indent === 4 && !isDash && currentWorkflow) {
      if (key !== "steps") throw err(line, `unknown key: ${key}`);
      if (currentWorkflow.inSteps) throw err(line, `duplicate "steps"`);
      if (value !== "") throw err(line, `"steps" must be a list`);
      currentWorkflow.inSteps = true;
    } else if (indent === 6 && isDash && currentWorkflow?.inSteps) {
      flushStep();
      if (key !== "id") throw err(line, `each workflow step must start with "- id:"`);
      currentStep = { line, seen: new Set() };
      stepField(key, value, line);
    } else if (indent === 8 && !isDash && currentStep) {
      stepField(key, value, line);
    } else {
      throw err(line, "unexpected indentation");
    }
  });
  flushAll();
  if (version === undefined) throw new AiconError("aicon.yml: missing \"version: 1\"", ExitCode.Usage);

  for (const wf of workflows) validateWorkflow(wf, aliasSeen);
  return { version: 1, agents, workflows, dir };
}

const TEMPLATE_REF_RE = /\{\{steps\.([a-z0-9][a-z0-9-]*)\.output\}\}/g;

/** Cross-reference and acyclicity checks that need the whole manifest. */
function validateWorkflow(wf: WorkflowDef, agentAliases: Set<string>): void {
  const byId = new Map(wf.steps.map((s) => [s.id, s]));
  for (const step of wf.steps) {
    if (!agentAliases.has(step.agent)) {
      throw err(step.line, `workflow "${wf.name}" step "${step.id}" references unknown agent: ${step.agent}`);
    }
    for (const need of step.needs) {
      if (!byId.has(need)) {
        throw err(step.line, `workflow "${wf.name}" step "${step.id}" references unknown step: ${need}`);
      }
    }
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (step: WorkflowStep): void => {
    const s = state.get(step.id);
    if (s === "done") return;
    if (s === "visiting") {
      throw err(step.line, `workflow "${wf.name}" has a cycle in "needs" at step "${step.id}"`);
    }
    state.set(step.id, "visiting");
    for (const need of step.needs) visit(byId.get(need)!);
    state.set(step.id, "done");
  };
  for (const step of wf.steps) visit(step);

  // Template references must point at steps this step (transitively) needs,
  // so the referenced output always exists by the time the step runs.
  const ancestorsOf = (step: WorkflowStep): Set<string> => {
    const out = new Set<string>();
    const walk = (s: WorkflowStep): void => {
      for (const need of s.needs) {
        if (out.has(need)) continue;
        out.add(need);
        walk(byId.get(need)!);
      }
    };
    walk(step);
    return out;
  };
  for (const step of wf.steps) {
    const ancestors = ancestorsOf(step);
    for (const text of [step.prompt, step.input]) {
      if (!text) continue;
      for (const match of text.matchAll(TEMPLATE_REF_RE)) {
        const ref = match[1]!;
        if (!byId.has(ref)) {
          throw err(step.line, `workflow "${wf.name}" step "${step.id}" references unknown step: ${ref}`);
        }
        if (!ancestors.has(ref)) {
          throw err(step.line, `workflow "${wf.name}" step "${step.id}" does not depend on step "${ref}" it references`);
        }
      }
    }
  }
}

/** Replace {{steps.<id>.output}} references with completed step outputs. */
export function renderWorkflowTemplate(text: string, outputs: Map<string, string>): string {
  return text.replace(TEMPLATE_REF_RE, (_m, id: string) => outputs.get(id) ?? "");
}

export function loadProjectManifest(dir: string): ProjectManifest {
  const path = join(dir, "aicon.yml");
  if (!existsSync(path)) throw new AiconError(`aicon.yml not found in: ${dir}`, ExitCode.Usage);
  return parseProjectManifest(readFileSync(path, "utf8"), dir);
}

/** Walk up from startDir; stop at the first aicon.yml and never cross a Git root. */
export function findProjectDir(startDir: string): string | null {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, "aicon.yml"))) return dir;
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
