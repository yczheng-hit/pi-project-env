import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CONFIG_FILENAME,
  deriveProjectId,
  mergeAgentsEnvConfig,
  resolveDefaultMemoryPolicy,
  serializeConfigYaml,
  slugify,
} from "./config.js";
import { applyTemplateFile, mergeAgentsMd, removeTemplateFile, writeIfChanged } from "./files.js";
import { BasicMemoryAdapter, type MemoryAdapter } from "./memory/adapter.js";
import { resolveMemory } from "./memory/resolver.js";
import { generateEnvPlan, type ModelCompleter } from "./planner.js";
import { inspectParentDir, scanRepository, scanRulesInDir } from "./scanner.js";
import {
  isMemoryReady,
  renderAgentsManagedBlock,
  renderCustomSkill,
  renderMemoryWorkflowSkill,
  renderRuleMarkdown,
  validateSkillMarkdown,
  type RuleIndexEntry,
} from "./templates.js";
import type {
  ConflictDetail,
  ExecutionReport,
  MemoryPolicy,
  RepoSnapshot,
  UIHandler,
} from "./types.js";

export interface RunProjectEnvOptions {
  cwd: string;
  userGoal: string;
  completer: ModelCompleter;
  adapter?: MemoryAdapter;
  defaultMemoryPolicy?: MemoryPolicy;
  ui?: UIHandler;
  /** Require per-item human approval (proposal + diff + verification plan) before writing Skills or Rules in UI mode. */
  confirmArtifacts?: boolean;
}

export const NOOP_UI: UIHandler = {
  hasUI: false,
  async input() {
    return undefined;
  },
  async select() {
    return undefined;
  },
  async confirm() {
    return false;
  },
  notify() {},
};

function normalizeLineKey(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[\s。.,，；;：:!！?？`"'“”‘’]+/g, "");
}

function mergeRequirements(
  existing: string[],
  action: "keep" | "merge" | "set",
  incoming: string[],
): string[] {
  if (action === "keep") {
    return [...existing];
  }
  const base = action === "merge" ? [...existing] : [];
  const seen = new Set(base.map(normalizeLineKey));
  const merged = [...base];
  for (const item of incoming) {
    const key = normalizeLineKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item.trim());
  }
  return merged;
}

function computeFinalGoal(
  snapshot: RepoSnapshot,
  goalAction: "keep" | "set" | "clear",
  plannedGoal?: string,
): string {
  const existingGoal = snapshot.existingProjectGoal;
  if (goalAction === "clear") return "";
  if (goalAction === "keep") return existingGoal;
  return plannedGoal ?? existingGoal;
}

export async function runProjectEnv(options: RunProjectEnvOptions): Promise<ExecutionReport> {
  const cwd = options.cwd;
  const ui = options.ui ?? NOOP_UI;
  const adapter = options.adapter ?? new BasicMemoryAdapter();
  const defaultPolicy = resolveDefaultMemoryPolicy(options.defaultMemoryPolicy);

  // 1. Scan repository current state
  const snapshot = scanRepository(cwd);
  const mode: "init" | "update" = snapshot.isInitialized ? "update" : "init";

  // 2. Ask real LLM for structured change plan
  const plan = await generateEnvPlan(options.userGoal, snapshot, options.completer);

  // 3. Determine stable project identity & goal (goal lives solely in AGENTS.md)
  const projectId =
    snapshot.existingConfig?.project?.id || deriveProjectId(cwd, snapshot.gitRemote);
  const projectName = plan.project.name || snapshot.existingConfig?.project?.name || snapshot.dirName;
  const projectGoal = computeFinalGoal(snapshot, plan.project.goal_action, plan.project.goal);

  const subprojectWarnings: string[] = [];
  let projectParent: string | undefined;
  let resolvedParentInfo = snapshot.detectedParent;

  if (plan.project.is_subproject || snapshot.existingConfig?.project?.parent) {
    const requestedParent = plan.project.parent_path?.trim();
    if (requestedParent && requestedParent !== "auto") {
      const inspected = inspectParentDir(cwd, resolve(cwd, requestedParent));
      if (inspected) {
        projectParent = inspected.relativePath;
        resolvedParentInfo = inspected;
      } else {
        subprojectWarnings.push(
          `指定的父目录 "${requestedParent}" 不存在或不是目录，已回退为自动探测。`,
        );
      }
    }

    if (!projectParent) {
      const existingParent = snapshot.existingConfig?.project?.parent;
      if (existingParent && existingParent !== "auto") {
        const inspected = inspectParentDir(cwd, resolve(cwd, existingParent));
        if (inspected) {
          projectParent = inspected.relativePath;
          resolvedParentInfo = inspected;
        }
      }
    }

    if (!projectParent && snapshot.detectedParent) {
      projectParent = snapshot.detectedParent.relativePath;
      resolvedParentInfo = snapshot.detectedParent;
    }

    if (!projectParent) {
      projectParent = "auto";
      resolvedParentInfo = undefined;
      subprojectWarnings.push(
        "未在当前目录的上级探测到父项目（.agents-env.yaml / AGENTS.md / .git），已记录 parent: auto 并在 AGENTS.md 写入逐级向上查找指引。",
      );
    }
  }
  // 4. Resolve memory backend decision
  const memoryResult = await resolveMemory({
    isInitialized: snapshot.isInitialized,
    projectId,
    projectName,
    defaultPolicy,
    existing: snapshot.existingConfig?.memory,
    intent: plan.memory.intent,
    requestedWriteStore: plan.memory.write_store,
    requestedReadOnlyStores: plan.memory.read_only_stores,
    adapter,
    ui,
  });

  // 5. Merge .agents-env.yaml (preserving unrelated and unknown fields; goal stays in AGENTS.md)
  const mergedConfig = mergeAgentsEnvConfig({
    existing: snapshot.existingConfig,
    projectId,
    projectName,
    projectParent,
    knowledgeAction: plan.knowledge.action,
    knowledgeSources: plan.knowledge.sources,
    memory: memoryResult.memory,
  });

  const created: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const preserved: string[] = [];
  const pending: string[] = [...memoryResult.pending];
  const warnings: string[] = [...subprojectWarnings, ...memoryResult.warnings];
  const conflicts: ConflictDetail[] = [];

  const recordOutcome = (
    relPath: string,
    status: "created" | "updated" | "preserved" | "skipped",
  ) => {
    if (status === "created") created.push(relPath);
    else if (status === "updated") updated.push(relPath);
    else if (status === "preserved") preserved.push(relPath);
  };

  // Write .agents-env.yaml if changed
  const yamlContent = serializeConfigYaml(mergedConfig);
  recordOutcome(CONFIG_FILENAME, writeIfChanged(cwd, CONFIG_FILENAME, yamlContent));

  // 6. Clean up disabled skills and materialize active skills (memory-workflow + explicit custom skills)
  const memoryReady = isMemoryReady(mergedConfig);
  const disabledSkills = new Set(plan.skills.disable);
  if (!memoryReady) {
    disabledSkills.add("memory-workflow");
  }

  // Remove disabled template skills from disk so Pi stops auto-discovering stale skills.
  for (const skillId of [...disabledSkills].sort()) {
    const relPath = `.pi/skills/${skillId}/SKILL.md`;
    const reason =
      skillId === "memory-workflow" && !memoryReady
        ? "记忆库已禁用或未就绪，需清理旧的 memory-workflow Skill"
        : `目标要求停用 Skill "${skillId}"`;
    const outcome = await removeTemplateFile(cwd, relPath, reason, ui);
    if (outcome.status === "removed") {
      removed.push(relPath);
    } else if (outcome.status === "preserved") {
      preserved.push(relPath);
      if (outcome.pendingMessage) pending.push(outcome.pendingMessage);
    }
  }

  // Preserve existing untouched/user-owned skills that are not being rewritten or disabled.
  const plannedCustomSkillNames = new Set(plan.skills.custom.map((c) => slugify(c.name)));
  for (const existingSkill of snapshot.existingSkills) {
    if (!existsSync(join(cwd, existingSkill.path))) continue;
    if (disabledSkills.has(existingSkill.name)) continue;
    if (existingSkill.name === "memory-workflow" && memoryReady) continue;
    if (plannedCustomSkillNames.has(existingSkill.name)) continue;
    if (!preserved.includes(existingSkill.path)) {
      preserved.push(existingSkill.path);
    }
  }

  const cliBinHint = process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN?.trim() || "basic-memory";

  // Materialize memory-workflow only when memory is ready and not explicitly disabled.
  const requireApproval = options.confirmArtifacts === true;
  const plannedArtifactOverview: string[] = [];
  if (memoryReady && !disabledSkills.has("memory-workflow")) {
    plannedArtifactOverview.push("  - [Skill] .pi/skills/memory-workflow/SKILL.md");
  }
  for (const custom of plan.skills.custom) {
    const safeName = slugify(custom.name);
    if (!disabledSkills.has(safeName)) {
      plannedArtifactOverview.push(`  - [Skill] .pi/skills/${safeName}/SKILL.md — ${custom.description}`);
    }
  }
  const plannedRuleRemovals = new Set(plan.rules.remove.map(slugify));
  for (const rule of plan.rules.add_or_update) {
    const safeId = slugify(rule.id);
    if (!plannedRuleRemovals.has(safeId)) {
      plannedArtifactOverview.push(`  - [Rule] .pi/rules/${safeId}.md — ${rule.title}`);
    }
  }
  const overviewLines =
    plannedArtifactOverview.length > 1
      ? [`本次计划变更的 Skill/Rule 总览 (${plannedArtifactOverview.length})：`, ...plannedArtifactOverview, ""]
      : undefined;

  // Materialize memory-workflow only when memory is ready and not explicitly disabled.
  if (memoryReady && !disabledSkills.has("memory-workflow")) {
    const relPath = ".pi/skills/memory-workflow/SKILL.md";
    const content = renderMemoryWorkflowSkill(mergedConfig, cliBinHint);
    const skillCheck = validateSkillMarkdown(content);
    if (!skillCheck.ok) {
      const msg = `跳过发布无效 Skill ${relPath}：${skillCheck.issues.join("；")}`;
      warnings.push(msg);
      pending.push(msg);
    } else {
      const outcome = await applyTemplateFile(cwd, relPath, content, ui, {
        requireApproval,
        reason: "项目记忆库已就绪，需要配套可执行的记忆库检索/写入 Skill",
        verificationPlan: "重载后确认 /skill:memory-workflow 可见并验证其中的 basic-memory 命令参数",
        overviewLines,
      });
      recordOutcome(relPath, outcome.status);
      if (outcome.conflict) conflicts.push(outcome.conflict);
      if (outcome.pendingMessage) pending.push(outcome.pendingMessage);
    }
  }

  // Materialize custom skills explicitly requested by user goal.
  for (const custom of plan.skills.custom) {
    const safeName = slugify(custom.name);
    if (disabledSkills.has(safeName)) continue;
    const relPath = `.pi/skills/${safeName}/SKILL.md`;
    const content = renderCustomSkill(custom);
    const skillCheck = validateSkillMarkdown(content);
    if (!skillCheck.ok) {
      const msg = `跳过发布无效 Skill ${relPath}：${skillCheck.issues.join("；")}`;
      warnings.push(msg);
      pending.push(msg);
      continue;
    }
    const outcome = await applyTemplateFile(cwd, relPath, content, ui, {
      requireApproval,
      reason: custom.description,
      verificationPlan: `重载后确认 /skill:${safeName} 出现在可用列表并试跑核心步骤`,
      overviewLines,
    });
    recordOutcome(relPath, outcome.status);
    if (outcome.conflict) conflicts.push(outcome.conflict);
    if (outcome.pendingMessage) pending.push(outcome.pendingMessage);
  }

  // 7. Execute rule removals, then materialize added/updated Rules
  const removedRuleIds = new Set(plan.rules.remove.map(slugify));
  for (const ruleId of [...removedRuleIds].sort()) {
    const relPath = `.pi/rules/${ruleId}.md`;
    const outcome = await removeTemplateFile(
      cwd,
      relPath,
      `目标要求移除规则 "${ruleId}"`,
      ui,
    );
    if (outcome.status === "removed") {
      removed.push(relPath);
    } else if (outcome.status === "preserved") {
      preserved.push(relPath);
      if (outcome.pendingMessage) pending.push(outcome.pendingMessage);
    }
  }

  const plannedRuleNames = new Set(plan.rules.add_or_update.map((r) => slugify(r.id)));

  // Record existing rules not touched by this plan as preserved.
  for (const existingRule of snapshot.existingRules) {
    if (!existsSync(join(cwd, existingRule.path))) {
      continue;
    }
    if (!plannedRuleNames.has(existingRule.name) && !removedRuleIds.has(existingRule.name)) {
      preserved.push(existingRule.path);
    }
  }

  for (const rule of plan.rules.add_or_update) {
    const safeId = slugify(rule.id);
    if (removedRuleIds.has(safeId)) continue;
    const relPath = `.pi/rules/${safeId}.md`;
    const content = renderRuleMarkdown(rule);
    const outcome = await applyTemplateFile(cwd, relPath, content, ui, {
      requireApproval,
      reason: rule.summary,
      verificationPlan: `校验 ${relPath} 触发条件与 AGENTS.md 索引路径，下次触发「${rule.trigger}」时核对规则生效`,
      overviewLines,
    });
    recordOutcome(relPath, outcome.status);
    if (outcome.conflict) conflicts.push(outcome.conflict);
    if (outcome.pendingMessage) pending.push(outcome.pendingMessage);
  }

  // Always build AGENTS.md rule index directly from the final on-disk `.pi/rules/*.md` files
  // so rejected, skipped, or conflict-preserved rules stay 100% consistent with disk.
  const finalDiskRules: RuleIndexEntry[] = scanRulesInDir(cwd)
    .map((r) => ({
      name: r.name,
      path: r.path,
      trigger: r.trigger || `涉及「${r.title || r.name}」相关任务`,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // 8. Render and merge AGENTS.md (explicit marker section only; includes Project Goal directly)
  const mergedRequirements = mergeRequirements(
    snapshot.existingAgentsRequirements,
    plan.project_requirements.action,
    plan.project_requirements.items,
  );

  const agentsManagedBlock = renderAgentsManagedBlock({
    cwd,
    config: mergedConfig,
    projectGoal,
    parentPath: projectParent,
    parentInfo: resolvedParentInfo,
    requirements: mergedRequirements,
    rules: finalDiskRules,
  });

  const nextAgentsMd = mergeAgentsMd(snapshot.existingAgentsMd, agentsManagedBlock);
  recordOutcome("AGENTS.md", writeIfChanged(cwd, "AGENTS.md", nextAgentsMd));

  const hasFileChanges = created.length > 0 || updated.length > 0 || removed.length > 0;

  return {
    mode,
    operationSummary: plan.operation_summary,
    projectGoal,
    created,
    updated,
    removed,
    preserved,
    pending,
    conflicts,
    warnings,
    memorySummary: memoryResult.summary,
    hasFileChanges,
    config: mergedConfig,
  };
}

export function formatExecutionReport(report: ExecutionReport): string {
  const lines: string[] = [
    `## /project-env 执行完成（${report.mode === "init" ? "初始化" : "增量更新"}）`,
    "",
    `- 本次操作：${report.operationSummary}`,
    `- 项目标识：\`${report.config.project.id}\`（名称：${report.config.project.name}）`,
    `- 项目目标：${report.projectGoal || "（未设置）"}`,
    `- 记忆库状态：${report.memorySummary}`,
    "",
    `- **已创建 (${report.created.length})**：${report.created.length > 0 ? report.created.join(", ") : "无"}`,
    `- **已更新 (${report.updated.length})**：${report.updated.length > 0 ? report.updated.join(", ") : "无"}`,
    `- **已移除 (${report.removed.length})**：${report.removed.length > 0 ? report.removed.join(", ") : "无"}`,
    `- **已保留 (${report.preserved.length})**：${report.preserved.length > 0 ? report.preserved.join(", ") : "无"}`,
    `- **待处理 (${report.pending.length})**：${report.pending.length > 0 ? "" : "无"}`,
  ];

  for (const item of report.pending) {
    lines.push(`  - ${item}`);
  }

  if (report.warnings.length > 0) {
    lines.push("", "### 提示与告警");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  if (report.conflicts.length > 0) {
    lines.push("", "### 冲突差异详情");
    for (const c of report.conflicts) {
      lines.push(`- \`${c.path}\`（处理结果：${c.resolution}）`, "```diff", c.diff, "```");
    }
  }

  if (!report.hasFileChanges) {
    lines.push("", "> 零变更：当前环境已满足目标，未重写任何文件。");
  }

  return lines.join("\n");
}
