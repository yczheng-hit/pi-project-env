import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILENAME, slugify } from "./config.js";
import { TEMPLATE_MARKER_PREFIX } from "./scanner.js";
import type {
  AgentsEnvConfig,
  CustomSkillSpec,
  KnowledgeSource,
  RepoSnapshot,
  RuleSpec,
} from "./types.js";

export const AGENTS_BEGIN_MARKER = "<!-- project-env:begin -->";
export const AGENTS_END_MARKER = "<!-- project-env:end -->";

export interface SkillIndexEntry {
  name: string;
  path: string;
  whenToUse: string;
}

export interface RuleIndexEntry {
  name: string;
  path: string;
  trigger: string;
}

export function isMemoryReady(config: AgentsEnvConfig): boolean {
  return config.memory?.status === "ready" && config.memory?.mode !== "disabled";
}

export function renderRepoDocsSkill(docs: string[], sources: KnowledgeSource[]): string {
  const existingDocs = [
    ...new Set([
      ...sources.filter((s) => s.type === "repo_doc" && s.path).map((s) => s.path as string),
      ...docs,
    ]),
  ].sort();

  const docLines =
    existingDocs.length > 0
      ? existingDocs.map((d) => `- \`${d}\``).join("\n")
      : "- 当前仓库尚无独立文档文件；新增文档后可同步登记到 `.agents-env.yaml` 的 `knowledge.sources`。";

  return [
    "---",
    "name: repo-docs-guide",
    "description: 优先查阅仓库内文档与项目配置以获取架构、约定与使用说明。",
    "---",
    `${TEMPLATE_MARKER_PREFIX} id=repo-docs-guide -->`,
    "",
    "# 仓库文档查阅指南",
    "",
    "在设计改动、回答项目问题或修改接口前，优先从仓库内已存在的文档获取事实依据。",
    "",
    "## 优先查阅路径",
    docLines,
    "",
    "## 执行步骤",
    `1. 读取 \`${CONFIG_FILENAME}\` 了解项目目标与已登记的知识来源。`,
    "2. 按需查阅上述仓库文档，避免依赖未经核实的假设。",
    "3. 若文档与代码实现存在差异，以代码与测试为准，并在变更中同步更新相关文档。",
    "",
  ].join("\n");
}

export function renderDevWorkflowSkill(stack: string[]): string {
  const stackLabel = stack.length > 0 ? stack.join(" / ") : "通用项目";
  const verificationHints: string[] = [];
  if (stack.includes("Python")) {
    verificationHints.push("运行项目的 Python 测试与静态检查（如 `pytest`、`ruff` 或项目配置命令）。");
  }
  if (stack.includes("Node.js/TypeScript")) {
    verificationHints.push("运行 `package.json` 中定义的构建、类型检查与测试脚本。");
  }
  if (stack.includes("Go")) {
    verificationHints.push("运行 `go test ./...` 与相关 lint 检查。");
  }
  if (verificationHints.length === 0) {
    verificationHints.push("运行项目已有的测试、构建或最小可复现验证命令确认改动有效。");
  }

  return [
    "---",
    "name: dev-workflow",
    `description: 适用于 ${stackLabel} 的标准需求分析、改动实施与验证流程。`,
    "---",
    `${TEMPLATE_MARKER_PREFIX} id=dev-workflow -->`,
    "",
    `# ${stackLabel} 开发工作流`,
    "",
    "## 执行步骤",
    `1. 读取 \`${CONFIG_FILENAME}\` 与 \`AGENTS.md\`，明确项目目标及适用规则。`,
    "2. 修改前先检查相关代码、文档和现有测试，保持最小且清晰的改动范围。",
    "3. 完成改动后执行验证：",
    ...verificationHints.map((h) => `   - ${h}`),
    "4. 总结变更内容、验证命令及未覆盖项。",
    "",
  ].join("\n");
}

export function renderMemoryWorkflowSkill(config: AgentsEnvConfig): string {
  const writeStore = config.memory?.write_store;
  const readOnlyStores = config.memory?.read_only_stores ?? [];

  const bindingLines: string[] = [];
  if (writeStore) {
    bindingLines.push(`- 项目写入库：\`${writeStore}\`（可查询、可写入项目决策与上下文）`);
  }
  if (readOnlyStores.length > 0) {
    bindingLines.push(
      `- 只读依赖库：${readOnlyStores.map((s) => `\`${s}\``).join("、")}（仅查询，不得写入）`,
    );
  }
  if (bindingLines.length === 0) {
    bindingLines.push("- 记忆库配置以 `.agents-env.yaml` 中 `memory` 字段为准。");
  }

  return [
    "---",
    "name: memory-workflow",
    "description: 按项目配置查询只读共享记忆库并在需要时将关键决策沉淀到项目记忆库。",
    "---",
    `${TEMPLATE_MARKER_PREFIX} id=memory-workflow -->`,
    "",
    "# 记忆库协作流程",
    "",
    "## 已绑定记忆库",
    ...bindingLines,
    "",
    "## 执行步骤",
    "1. 在开展跨模块设计或排查历史背景前，先查询已绑定的记忆库获取相关约定与决策。",
    readOnlyStores.length > 0
      ? "2. 对只读依赖库仅执行查询，不要向团队共享库写入项目临时记录。"
      : "2. 确认待写入信息具备长期复用价值，避免记录临时调试噪音。",
    writeStore
      ? `3. 完成重要架构决策、接口变更或故障复盘后，将结构化摘要写入 \`${writeStore}\`。`
      : "3. 如需持久化项目决策，请先在 `.agents-env.yaml` 中绑定可用写入库。",
    "",
  ].join("\n");
}

export function renderCustomSkill(spec: CustomSkillSpec): string {
  const safeName = slugify(spec.name);
  const steps =
    spec.steps.length > 0
      ? spec.steps.map((s, idx) => `${idx + 1}. ${s}`)
      : ["1. 阅读 `.agents-env.yaml` 与相关规则后执行任务。"];

  return [
    "---",
    `name: ${safeName}`,
    `description: ${spec.description}`,
    "---",
    `${TEMPLATE_MARKER_PREFIX} id=${safeName} -->`,
    "",
    `# ${safeName}`,
    "",
    `- 适用场景：${spec.when_to_use}`,
    "",
    "## 执行步骤",
    ...steps,
    "",
  ].join("\n");
}

export function renderRuleMarkdown(rule: RuleSpec): string {
  const safeId = slugify(rule.id);
  const guidelines =
    rule.guidelines.length > 0
      ? rule.guidelines.map((g) => `- ${g}`)
      : [`- 遵循「${rule.title}」相关约定并在改动前进行自检。`];

  return [
    `${TEMPLATE_MARKER_PREFIX} id=${safeId} -->`,
    `# ${rule.title}`,
    "",
    `- 触发条件：${rule.trigger}`,
    `- 规则摘要：${rule.summary}`,
    "",
    "## 具体要求",
    ...guidelines,
    "",
  ].join("\n");
}

export interface RenderAgentsBlockInput {
  cwd: string;
  config: AgentsEnvConfig;
  requirements: string[];
  skills: SkillIndexEntry[];
  rules: RuleIndexEntry[];
}

export function renderAgentsManagedBlock(input: RenderAgentsBlockInput): string {
  const { cwd, config, requirements, skills, rules } = input;
  const lines: string[] = [AGENTS_BEGIN_MARKER, ""];

  // Section 1: Project-specific requirements
  lines.push("## 项目专属要求", "");
  lines.push(`- 项目目标以 \`${CONFIG_FILENAME}\` 中的 \`project.goal\` 为唯一事实源。`);
  for (const req of requirements) {
    lines.push(`- ${req}`);
  }
  lines.push("");

  // Section 2: Environment usage instructions
  lines.push("## 环境使用说明", "");
  lines.push("### 项目配置与知识来源", "");
  lines.push(`- 项目配置入口：\`${CONFIG_FILENAME}\`（包含项目标识、目标及知识/记忆配置）。`);

  const repoSources = (config.knowledge?.sources ?? []).filter(
    (s) => s.type !== "repo_doc" || (s.path && existsSync(join(cwd, s.path))),
  );
  if (repoSources.length > 0) {
    lines.push("- 已登记知识来源：");
    for (const src of repoSources) {
      const target = src.path ? `\`${src.path}\`` : src.url ?? src.type;
      const desc = src.description ? ` — ${src.description}` : "";
      lines.push(`  - ${target}${desc}`);
    }
  }

  // Only include memory usage instructions when memory is actually ready.
  if (isMemoryReady(config)) {
    const parts: string[] = [];
    if (config.memory?.write_store) {
      parts.push(`项目写入库 \`${config.memory.write_store}\``);
    }
    if (config.memory?.read_only_stores && config.memory.read_only_stores.length > 0) {
      parts.push(
        `只读依赖库 ${config.memory.read_only_stores.map((s) => `\`${s}\``).join("、")}`,
      );
    }
    if (parts.length > 0) {
      lines.push(`- 记忆库绑定（已就绪）：${parts.join("；")}。`);
    }
  }
  lines.push("");

  // Skills routing
  lines.push("### 可用 Skills（按任务调用）", "");
  const existingSkills = skills.filter((s) => existsSync(join(cwd, s.path)));
  if (existingSkills.length > 0) {
    for (const skill of existingSkills) {
      lines.push(`- **${skill.name}**（\`${skill.path}\`）：${skill.whenToUse}`);
    }
  } else {
    lines.push("- 当前未启用内置 Skill，可根据需要放入 `.pi/skills/<skill-name>/SKILL.md`。");
  }
  lines.push("");

  // Rules routing: strictly "trigger + existing file path"
  lines.push("### 项目规则（触发条件 + 文件路径）", "");
  const existingRules = rules.filter((r) => existsSync(join(cwd, r.path)));
  if (existingRules.length > 0) {
    for (const rule of existingRules) {
      const cleanTrigger = rule.trigger.replace(/^当\s*/, "").replace(/\s*时$/, "");
      lines.push(`- 当 ${cleanTrigger} 时，阅读 \`${rule.path}\``);
    }
  } else {
    lines.push("- 当前无专项规则文件，可在 `.pi/rules/<rule-name>.md` 中按需补充。");
  }

  lines.push("", AGENTS_END_MARKER);
  return lines.join("\n");
}

export function getBuiltinSkillWhenToUse(skillId: string): string {
  switch (skillId) {
    case "repo-docs-guide":
      return "需要查阅项目文档、架构说明或核对仓库既有约定时调用。";
    case "dev-workflow":
      return "开展功能开发、缺陷修复及测试验证任务时调用。";
    case "memory-workflow":
      return "需要查询团队/项目记忆库或记录关键项目决策时调用。";
    default:
      return "按 Skill 说明在对应开发任务中调用。";
  }
}

export function defaultStackForSnapshot(snapshot: RepoSnapshot): string[] {
  return snapshot.detectedStack;
}
