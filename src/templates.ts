import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { CONFIG_FILENAME, slugify } from "./config.js";
import { TEMPLATE_MARKER_PREFIX } from "./scanner.js";
import type { AgentsEnvConfig, CustomSkillSpec, ParentProjectInfo, RuleSpec } from "./types.js";
export const AGENTS_BEGIN_MARKER = "<!-- project-env:begin -->";
export const AGENTS_END_MARKER = "<!-- project-env:end -->";

export const TEMPLATE_MARKER_REGEX = /^<!-- project-env:template id=([^\s]+)(?: sig=([a-f0-9]{12}))? -->$/m;

export function computeTemplateSignature(contentWithoutMarkerLine: string): string {
  return createHash("sha256").update(contentWithoutMarkerLine, "utf8").digest("hex").slice(0, 12);
}

/**
 * Inserts an explicit template marker with an inline 12-hex body signature.
 * Distinguishes normal template/config upgrades (untouched template)
 * from real manual edits without storing any hash table in .agents-env.yaml.
 */
export function buildSignedTemplate(id: string, beforeMarker: string[], afterMarker: string[]): string {
  const unsigned = [...beforeMarker, ...afterMarker].join("\n");
  const sig = computeTemplateSignature(unsigned);
  const marker = `${TEMPLATE_MARKER_PREFIX} id=${id} sig=${sig} -->`;
  return [...beforeMarker, marker, ...afterMarker].join("\n");
}

export type TemplateFileKind = "user_owned" | "untouched_template" | "modified_template";

export function inspectTemplateFile(content: string): TemplateFileKind {
  if (!content.includes(TEMPLATE_MARKER_PREFIX)) {
    return "user_owned";
  }
  const match = content.match(TEMPLATE_MARKER_REGEX);
  if (!match || !match[2]) {
    return "modified_template";
  }
  const expectedSig = match[2];
  const lines = content.split("\n");
  const idx = lines.findIndex((l) => TEMPLATE_MARKER_REGEX.test(l));
  if (idx === -1) return "modified_template";
  const withoutMarker = [...lines.slice(0, idx), ...lines.slice(idx + 1)].join("\n");
  const actualSig = computeTemplateSignature(withoutMarker);
  return actualSig === expectedSig ? "untouched_template" : "modified_template";
}

/**
 * Serializes Skill YAML frontmatter via the real `yaml` library so colons, quotes,
 * newlines, and other YAML special characters always produce valid parseable YAML.
 */
export function renderSkillFrontmatter(name: string, description: string): string[] {
  const serialized = YAML.stringify({ name, description }, { lineWidth: 0 }).trimEnd();
  return ["---", ...serialized.split("\n"), "---"];
}

export type SkillValidationResult =
  | { ok: true; name: string; description: string }
  | { ok: false; issues: string[] };

/**
 * Validates a Skill Markdown file using the real YAML parser (not regex heuristics):
 * - Frontmatter delimiters must be present at the top of the file
 * - Frontmatter must parse via YAML.parse() into a plain object without syntax errors
 * - `name` and `description` must both be non-empty strings (name single-line)
 * - Markdown body after frontmatter (excluding template marker) must be non-empty
 */
export function validateSkillMarkdown(content: string): SkillValidationResult {
  const issues: string[] = [];
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return {
      ok: false,
      issues: ["Skill 缺少合法的 YAML frontmatter（必须以 `---` 包裹位于文件开头）"],
    };
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(match[1]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      issues: [`Skill YAML frontmatter 解析失败：${msg}`],
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      issues: ["Skill YAML frontmatter 必须解析为键值映射对象"],
    };
  }

  const record = parsed as Record<string, unknown>;
  const rawName = record.name;
  const rawDesc = record.description;

  if (typeof rawName !== "string" || !rawName.trim()) {
    issues.push("Skill frontmatter 的 `name` 必须为非空字符串");
  } else if (/[\r\n]/.test(rawName)) {
    issues.push("Skill frontmatter 的 `name` 不得包含换行符");
  }

  if (typeof rawDesc !== "string" || !rawDesc.trim()) {
    issues.push("Skill frontmatter 的 `description` 必须为非空字符串");
  }

  const body = content
    .slice(match[0].length)
    .replace(TEMPLATE_MARKER_REGEX, "")
    .trim();
  if (!body) {
    issues.push("Skill 缺少正文操作步骤内容");
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    name: (rawName as string).trim(),
    description: (rawDesc as string).trim(),
  };
}

export interface RuleIndexEntry {
  name: string;
  path: string;
  trigger: string;
}

export function isMemoryReady(config: AgentsEnvConfig): boolean {
  return config.memory?.status === "ready" && config.memory?.mode !== "disabled";
}

export function renderMemoryWorkflowSkill(config: AgentsEnvConfig, cliCommand = "basic-memory"): string {
  const writeStore = config.memory?.write_store;
  const readOnlyStores = config.memory?.read_only_stores ?? [];

  const bindingLines: string[] = [];
  if (writeStore) {
    bindingLines.push(`- 项目写入库：\`${writeStore}\`（可查询、可写入项目决策与上下文）`);
  }
  if (readOnlyStores.length > 0) {
    bindingLines.push(
      `- 只读依赖库：${readOnlyStores.map((s) => `\`${s}\``).join("、")}（仅查询，禁止写入）`,
    );
  }
  if (bindingLines.length === 0) {
    bindingLines.push("- 记忆库配置以 `.agents-env.yaml` 中 `memory` 字段为准。");
  }

  const commandLines: string[] = ["```bash"];
  const searchStores = [...new Set([...(writeStore ? [writeStore] : []), ...readOnlyStores])];
  for (const store of searchStores) {
    commandLines.push(
      `# 查询记忆库 ${store}${readOnlyStores.includes(store) && store !== writeStore ? "（只读）" : ""}`,
      `${cliCommand} tool search "<关键词>" --project "${store}" --local --json`,
    );
  }
  if (writeStore) {
    commandLines.push(
      `# 查看项目库 ${writeStore} 最近记录`,
      `${cliCommand} tool recent --project "${writeStore}" --local`,
      `# 写入项目决策到 ${writeStore}`,
      `${cliCommand} tool write --title "<决策标题>" --directory decisions --project "${writeStore}" --local --content "<Markdown摘要>"`,
    );
  }
  commandLines.push("```");

  return buildSignedTemplate(
    "memory-workflow",
    renderSkillFrontmatter(
      "memory-workflow",
      "通过 Basic Memory CLI/MCP 查询已绑定的只读共享库，并将关键决策沉淀到项目记忆库。",
    ),
    [
      "",
      "# 记忆库协作流程",
      "",
      "## 已绑定记忆库",
      ...bindingLines,
      "",
      "## 可执行命令（Basic Memory CLI）",
      "若当前会话已接入 Basic Memory MCP，可直接调用对应的 `bm_search` / `bm_read` / `bm_write` 工具；否则通过 `bash` 执行以下命令：",
      "",
      ...commandLines,
      "",
      "## 执行步骤",
      "1. 在开展跨模块设计或排查历史背景前，先执行 `tool search` 查询已绑定的记忆库获取既有约定与决策。",
      readOnlyStores.length > 0
        ? `2. 对只读依赖库（${readOnlyStores.map((s) => `\`${s}\``).join("、")}）仅执行 \`tool search\` / \`tool read\`，严禁执行 \`tool write\`。`
        : "2. 确认待写入信息具备长期复用价值，避免记录临时调试噪音。",
      writeStore
        ? `3. 完成重要架构决策、接口变更或故障复盘后，使用 \`tool write --project "${writeStore}"\` 将结构化摘要写入项目库。`
        : "3. 当前未绑定写入库，仅执行查询操作。",
      "",
    ],
  );
}

export function renderCustomSkill(spec: CustomSkillSpec): string {
  const safeName = slugify(spec.name);
  const steps =
    spec.steps.length > 0
      ? spec.steps.map((s, idx) => `${idx + 1}. ${s}`)
      : ["1. 阅读 `AGENTS.md` 与相关规则后执行任务。"];

  return buildSignedTemplate(
    safeName,
    renderSkillFrontmatter(safeName, spec.description),
    [
      "",
      `# ${safeName}`,
      "",
      `- 适用场景：${spec.when_to_use}`,
      "",
      "## 执行步骤",
      ...steps,
      "",
    ],
  );
}

export function renderRuleMarkdown(rule: RuleSpec): string {
  const safeId = slugify(rule.id);
  const guidelines =
    rule.guidelines.length > 0
      ? rule.guidelines.map((g) => `- ${g}`)
      : [`- 遵循「${rule.title}」相关约定并在改动前进行自检。`];

  return buildSignedTemplate(
    safeId,
    [],
    [
      `# ${rule.title}`,
      "",
      `- 触发条件：${rule.trigger}`,
      `- 规则摘要：${rule.summary}`,
      "",
      "## 具体要求",
      ...guidelines,
      "",
    ],
  );
}

export interface RenderAgentsBlockInput {
  cwd: string;
  config: AgentsEnvConfig;
  projectGoal: string;
  parentPath?: string;
  parentInfo?: ParentProjectInfo;
  requirements: string[];
  rules: RuleIndexEntry[];
}

export function renderAgentsManagedBlock(input: RenderAgentsBlockInput): string {
  const { cwd, config, projectGoal, parentPath, parentInfo, requirements, rules } = input;
  const lines: string[] = [AGENTS_BEGIN_MARKER, ""];

  // Section 1: Project Goal (single source of truth directly in AGENTS.md)
  lines.push("## 项目目标", "");
  lines.push(projectGoal.trim() || "（暂未设置）");
  lines.push("");

  // Optional Section: Parent project relationship (subprojects only)
  if (parentPath) {
    lines.push("## 父项目关系", "");
    if (parentPath === "auto" || !parentInfo) {
      lines.push(
        "- 当前目录为子项目。开展任务前，请从当前目录逐级向上查找父项目根目录（优先匹配 `.agents-env.yaml`、`AGENTS.md` 或 `.git`）。",
      );
      lines.push(
        "- 优先级：本子目录的配置与规则优先于父项目；未单独约定的部分沿用父项目规范。",
      );
    } else {
      lines.push(
        `- 当前目录为子项目，父项目目录位于 \`${parentPath}\`（若目录层级变化，可逐级向上查找最近的 \`.agents-env.yaml\`、\`AGENTS.md\` 或 \`.git\` 根目录）。`,
      );
      const entries: string[] = [];
      if (parentInfo.hasConfig) {
        entries.push(`\`${parentPath}/${CONFIG_FILENAME}\``);
      }
      if (parentInfo.hasRulesDir) {
        entries.push(`\`${parentPath}/.pi/rules/\``);
      }
      if (entries.length > 0) {
        lines.push(`- 父项目配置与规则入口：${entries.join("、")}。`);
      }
      lines.push(
        "- 优先级：本子目录的 `AGENTS.md` 与 `.pi/rules/` 优先于父项目；未单独约定的部分沿用父项目规范。",
      );
    }
    lines.push("");
  }

  // Section 2: Project-specific requirements (only if present)
  if (requirements.length > 0) {
    lines.push("## 项目专属要求", "");
    for (const req of requirements) {
      lines.push(`- ${req}`);
    }
    lines.push("");
  }

  // Section 3: Environment usage instructions
  lines.push("## 环境使用说明", "");
  lines.push("### 项目配置与知识来源", "");
  lines.push(`- 项目配置入口：\`${CONFIG_FILENAME}\`（包含项目标识及知识/记忆配置）。`);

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
