export type MemoryPolicy = "disabled" | "create_project";
export type MemoryMode = "disabled" | "bind" | "create";
export type MemoryStatus = "disabled" | "ready" | "pending" | "failed" | "conflict";

export interface KnowledgeSource {
  type: string;
  path?: string;
  url?: string;
  description?: string;
  [key: string]: unknown;
}

export interface MemoryConfig {
  mode: MemoryMode;
  status: MemoryStatus;
  adapter?: string;
  write_store?: string;
  read_only_stores?: string[];
  error?: string;
  [key: string]: unknown;
}

export interface ProjectConfig {
  id: string;
  name: string;
  parent?: string;
  [key: string]: unknown;
}

export interface ParentProjectInfo {
  relativePath: string;
  absPath: string;
  hasConfig: boolean;
  hasAgentsMd: boolean;
  hasRulesDir: boolean;
  config?: AgentsEnvConfig;
}

export interface AgentsEnvConfig {
  schema_version: number;
  project: ProjectConfig;
  knowledge?: {
    sources?: KnowledgeSource[];
    [key: string]: unknown;
  };
  memory?: MemoryConfig;
  auto_update?: boolean;
  [key: string]: unknown;
}

export interface RuleSpec {
  id: string;
  title: string;
  trigger: string;
  summary: string;
  guidelines: string[];
}

export interface CustomSkillSpec {
  name: string;
  description: string;
  when_to_use: string;
  steps: string[];
}

export interface EnvPlan {
  operation_summary: string;
  project: {
    name?: string;
    goal_action: "keep" | "set" | "clear";
    goal?: string;
    goal_explicitly_requested?: boolean;
    is_subproject?: boolean;
    parent_path?: string;
  };
  knowledge: {
    action: "keep" | "set" | "merge";
    sources: KnowledgeSource[];
  };
  memory: {
    intent: "unspecified" | "disable" | "bind" | "create";
    write_store?: string;
    read_only_stores?: string[];
  };
  skills: {
    enable: string[];
    disable: string[];
    custom: CustomSkillSpec[];
  };
  rules: {
    add_or_update: RuleSpec[];
    remove: string[];
  };
  project_requirements: {
    action: "keep" | "merge" | "set";
    items: string[];
  };
}

export interface RepoSnapshot {
  cwd: string;
  isInitialized: boolean;
  isEmptyRepo: boolean;
  dirName: string;
  gitRemote?: string;
  detectedParent?: ParentProjectInfo;
  existingConfig?: AgentsEnvConfig;
  existingConfigRaw?: string;
  existingAgentsMd?: string;
  existingProjectGoal: string;
  existingAgentsRequirements: string[];
  existingSkills: Array<{ name: string; path: string; isTemplate: boolean; summary?: string }>;
  existingRules: Array<{ name: string; path: string; isTemplate: boolean; trigger?: string; title?: string }>;
  docs: string[];
  readmeExcerpt?: string;
  detectedStack: string[];
  manifestSummary?: string;
}

export interface UIHandler {
  hasUI: boolean;
  input(prompt: string, placeholder?: string): Promise<string | undefined>;
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, level?: "info" | "warning" | "error"): void;
  showPreview?(title: string, lines: string[]): void;
}

export interface ConflictDetail {
  path: string;
  diff: string;
  resolution: "kept" | "overwritten" | "pending";
}

export interface ExecutionReport {
  mode: "init" | "update";
  operationSummary: string;
  projectGoal: string;
  created: string[];
  updated: string[];
  removed: string[];
  preserved: string[];
  pending: string[];
  conflicts: ConflictDetail[];
  warnings: string[];
  memorySummary: string;
  hasFileChanges: boolean;
  config: AgentsEnvConfig;
}

export interface TurnToolSummary {
  name: string;
  target?: string;
  isError?: boolean;
  preview?: string;
}

export interface TurnDigest {
  turnKey: string;
  userPrompt: string;
  assistantReply: string;
  tools: TurnToolSummary[];
}

export type LessonCandidateStatus = "confirmed" | "unverified";
export type LessonRecommendedTarget = "memory" | "rule" | "skill" | "check_or_test";
export type LessonRecurrenceDiagnosis =
  | "not_recalled"
  | "vague_rule"
  | "not_executed"
  | "stale_rule"
  | "none";

export interface LessonCandidate {
  title: string;
  slug?: string;
  problem: string;
  evidence: string;
  cause: string;
  applicability: string;
  nextAction: string;
  verification: string;
  status: LessonCandidateStatus;
  recommendedTarget: LessonRecommendedTarget;
  recurrenceDiagnosis?: LessonRecurrenceDiagnosis;
  relatedExisting?: string;
}

export interface LessonHandoffPayload {
  cwd: string;
  source: "btw";
  presetRole?: string | null;
  createdAt?: string;
  candidates: LessonCandidate[];
}

export interface MemoryLessonSpec {
  store: string;
  command: string[];
  folder: string;
  title: string;
  slug: string;
  tags: string[];
  content: string;
}

export interface SuggestionItem {
  id: string;
  kind: "skill" | "rule" | "memory";
  action: "create" | "update";
  targetPath: string;
  reason: string;
  updatePlan: string;
  verificationPlan: string;
  ruleSpec?: RuleSpec;
  skillSpec?: CustomSkillSpec;
  memorySpec?: MemoryLessonSpec;
  lessonMeta?: LessonCandidate;
}

export interface VerificationResult {
  targetPath: string;
  ok: boolean;
  checks: string[];
  issues: string[];
  manualCheck: string;
}
