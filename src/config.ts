import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import YAML from "yaml";
import type { AgentsEnvConfig, KnowledgeSource, MemoryConfig, MemoryPolicy } from "./types.js";

export const SCHEMA_VERSION = 1;
export const CONFIG_FILENAME = ".agents-env.yaml";

export function slugify(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "project";
}

/**
 * Generates a deterministic project.id from directory name and optional git remote.
 * Once persisted in .agents-env.yaml, the stored id is always reused.
 */
export function deriveProjectId(cwd: string, gitRemote?: string): string {
  const name = slugify(basename(cwd));
  const seed = gitRemote ? `${name}:${gitRemote.trim().toLowerCase()}` : `${name}:${cwd}`;
  const suffix = createHash("sha256").update(seed).digest("hex").slice(0, 6);
  return `${name}-${suffix}`;
}

export function deriveMemoryStoreName(projectId: string): string {
  return `proj-${slugify(projectId)}`;
}

export function resolveDefaultMemoryPolicy(override?: MemoryPolicy): MemoryPolicy {
  if (override === "disabled" || override === "create_project") {
    return override;
  }
  const envVal = process.env.PI_PROJECT_ENV_DEFAULT_MEMORY_POLICY?.trim();
  if (envVal === "create_project" || envVal === "disabled") {
    return envVal;
  }
  const globalCfgPath = join(homedir(), ".pi", "agent", "project-env.json");
  if (existsSync(globalCfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(globalCfgPath, "utf8")) as {
        defaultMemoryPolicy?: string;
      };
      if (parsed.defaultMemoryPolicy === "create_project" || parsed.defaultMemoryPolicy === "disabled") {
        return parsed.defaultMemoryPolicy;
      }
    } catch {
      // Ignore malformed user settings file and fall back to default.
    }
  }
  return "disabled";
}

export function parseConfigYaml(raw: string): AgentsEnvConfig | undefined {
  const parsed = YAML.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as AgentsEnvConfig;
}

export function serializeConfigYaml(config: AgentsEnvConfig): string {
  return YAML.stringify(config, {
    indent: 2,
    lineWidth: 100,
  });
}

function dedupeSources(
  sources: KnowledgeSource[],
  existingSources: KnowledgeSource[] = [],
): KnowledgeSource[] {
  const existingByKey = new Map<string, KnowledgeSource>();
  for (const s of existingSources) {
    existingByKey.set(`${s.type}|${s.path ?? ""}|${s.url ?? ""}`, s);
  }
  const seen = new Set<string>();
  const result: KnowledgeSource[] = [];
  for (const source of sources) {
    const key = `${source.type}|${source.path ?? ""}|${source.url ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Preserve existing source metadata (e.g. description / custom keys) to avoid wording churn.
    result.push(existingByKey.get(key) ?? source);
  }
  return result;
}

export interface MergeConfigInput {
  existing?: AgentsEnvConfig;
  projectId: string;
  projectName: string;
  projectParent?: string;
  knowledgeAction: "keep" | "set" | "merge";
  knowledgeSources: KnowledgeSource[];
  memory: MemoryConfig;
}

/**
 * Merges updated environment fields into existing config while preserving
 * unrelated keys and unknown fields at both top-level and nested sections.
 * Project goal is maintained solely in AGENTS.md (legacy project.goal in YAML is stripped).
 */
export function mergeAgentsEnvConfig(input: MergeConfigInput): AgentsEnvConfig {
  const base: Record<string, unknown> = input.existing ? { ...input.existing } : {};
  const existingProject: Record<string, unknown> =
    input.existing?.project && typeof input.existing.project === "object"
      ? { ...input.existing.project }
      : {};
  const { goal: _legacyGoal, ...restProject } = existingProject;

  const mergedProject: AgentsEnvConfig["project"] = {
    ...restProject,
    id: input.existing?.project?.id || input.projectId,
    name: input.projectName || input.existing?.project?.name || "project",
  };
  if (input.projectParent) {
    mergedProject.parent = input.projectParent;
  }

  let mergedKnowledge = input.existing?.knowledge
    ? { ...input.existing.knowledge }
    : undefined;

  const existingSources = Array.isArray(input.existing?.knowledge?.sources)
    ? input.existing.knowledge.sources
    : [];

  if (input.knowledgeAction === "set") {
    const sources = dedupeSources(input.knowledgeSources, existingSources);
    if (sources.length > 0 || mergedKnowledge) {
      mergedKnowledge = { ...(mergedKnowledge ?? {}), sources };
    }
  } else if (input.knowledgeAction === "merge") {
    const sources = dedupeSources([...existingSources, ...input.knowledgeSources], existingSources);
    if (sources.length > 0 || mergedKnowledge) {
      mergedKnowledge = { ...(mergedKnowledge ?? {}), sources };
    }
  }

  const existingMemory: Record<string, unknown> =
    input.existing?.memory && typeof input.existing.memory === "object"
      ? { ...input.existing.memory }
      : {};

  // Strip transient fields before applying the newly resolved memory state,
  // while preserving any unknown custom fields under `memory`.
  const {
    mode: _m,
    status: _s,
    adapter: _a,
    write_store: _w,
    read_only_stores: _r,
    error: _e,
    ...unknownMemoryFields
  } = existingMemory;

  const cleanMemory: MemoryConfig = {
    ...unknownMemoryFields,
    mode: input.memory.mode,
    status: input.memory.status,
  };
  if (input.memory.adapter) {
    cleanMemory.adapter = input.memory.adapter;
  }
  if (input.memory.write_store) {
    cleanMemory.write_store = input.memory.write_store;
  }
  if (input.memory.read_only_stores && input.memory.read_only_stores.length > 0) {
    cleanMemory.read_only_stores = [...new Set(input.memory.read_only_stores)];
  }
  if (input.memory.error) {
    cleanMemory.error = input.memory.error;
  }

  const result: AgentsEnvConfig = {
    ...base,
    schema_version:
      typeof input.existing?.schema_version === "number"
        ? input.existing.schema_version
        : SCHEMA_VERSION,
    project: mergedProject,
  };

  if (mergedKnowledge) {
    result.knowledge = mergedKnowledge;
  }
  result.memory = cleanMemory;

  return result;
}

/**
 * Auto-update suggestions are active ONLY in repositories initialized via `/project-env`
 * (i.e. `.agents-env.yaml` exists) and not explicitly disabled (`auto_update: false`).
 */
export function isAutoUpdateEnabled(cwd: string): { initialized: boolean; enabled: boolean } {
  const configPath = join(cwd, CONFIG_FILENAME);
  if (!existsSync(configPath)) {
    return { initialized: false, enabled: false };
  }
  try {
    const parsed = parseConfigYaml(readFileSync(configPath, "utf8"));
    if (!parsed) return { initialized: false, enabled: false };
    return { initialized: true, enabled: parsed.auto_update !== false };
  } catch {
    return { initialized: false, enabled: false };
  }
}

export function setAutoUpdateEnabled(cwd: string, enabled: boolean): boolean {
  const configPath = join(cwd, CONFIG_FILENAME);
  if (!existsSync(configPath)) return false;
  const raw = readFileSync(configPath, "utf8");
  const parsed = parseConfigYaml(raw);
  if (!parsed) return false;
  const next: AgentsEnvConfig = {
    ...parsed,
    auto_update: enabled,
  };
  writeFileSync(configPath, serializeConfigYaml(next), "utf8");
  return true;
}
