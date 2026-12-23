import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isAutoUpdateEnabled, slugify } from "./config.js";
import { createLineDiff, mergeAgentsMd, writeIfChanged } from "./files.js";
import { formatLessonMetaLines, writeMemoryLessonWithCli } from "./lessons.js";
import { extractJsonFromText, type ModelCompleter } from "./planner.js";
import { buildRuntimePromptSection } from "./runtime.js";
import { inspectParentDir, scanRepository, scanRulesInDir } from "./scanner.js";
import {
  renderAgentsManagedBlock,
  renderCustomSkill,
  renderRuleMarkdown,
  validateSkillMarkdown,
  type RuleIndexEntry,
} from "./templates.js";
import type {
  CustomSkillSpec,
  MemoryLessonSpec,
  RepoSnapshot,
  RuleSpec,
  SuggestionItem,
  TurnDigest,
  TurnToolSummary,
  UIHandler,
  VerificationResult,
} from "./types.js";

const ENGINEERING_TOOLS = new Set([
  "write",
  "edit",
  "replace",
  "replace_match",
  "insert",
  "move",
  "copy",
  "bash",
]);

const PREFERENCE_SIGNAL_REGEX =
  /以后|下次|记住|不要再|禁止|必须|约定|规范|规则|流程|总是|优先|skill|rule|踩坑|注意/i;

const ADVISOR_SYSTEM_PROMPT = `你是 Pi Coding Agent 插件 /project-env 的旁路环境顾问（不参与主线对话）。
你只负责在一次开发对话结束后，克制地评估本轮是否产生了**值得沉淀为项目 Rule（.pi/rules/）或 Skill（.pi/skills/）**的高价值经验。

严格遵守以下克制原则（宁缺毋滥）：
1. 只有在出现以下 4 类明确信号之一时，才输出 should_propose = true：
   - 解决了项目特有的环境/架构/工具链坑，值得固化为 Rule 避免重犯；
   - 用户明确纠正了 AI 的做法、禁忌、风格或约束，值得写入或更新 Rule；
   - 本轮跑通了一套可重复执行的项目专属多步流程（如发布/构建/迁移），值得沉淀为 Skill；
   - 现有某条 Skill 或 Rule 与本轮代码事实冲突或已过时，需要更新。
2. 普通问答、一次性临时修改、常识性工程习惯（如“改代码前看测试”）绝不要建议，直接返回 { "should_propose": false, "suggestions": [] }。
3. 最多输出 2 条建议；每条必须包含清晰的原因 (reason)、更新方案 (update_plan)、可执行验证方案 (verification_plan)，以及完整的 rule_spec 或 skill_spec。
4. 若当前仓库记忆库已禁用，不要在建议中出现记忆库相关步骤。

仅输出一个合法 JSON 对象：
{
  "should_propose": false,
  "suggestions": [
    {
      "kind": "rule | skill",
      "action": "create | update",
      "reason": "一句话说明为什么值得沉淀或更新",
      "update_plan": "一句话说明具体改动内容",
      "verification_plan": "一句话说明如何验证该规则或 Skill 生效",
      "rule_spec": {
        "id": "kebab-case-id",
        "title": "规则标题",
        "trigger": "修改某类文件或接口",
        "summary": "一句话摘要",
        "guidelines": ["具体可执行要求 1", "具体可执行要求 2"]
      },
      "skill_spec": {
        "name": "kebab-case-name",
        "description": "一句话描述触发场景与作用",
        "when_to_use": "适用场景",
        "steps": ["步骤 1", "步骤 2"]
      }
    }
  ]
}`;

export interface SessionBranchEntryLike {
  id?: string;
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
    toolName?: string;
    isError?: boolean;
  };
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const rec = block as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
  }
  return parts.join("\n").trim();
}

/**
 * Extracts a compact skim of the latest completed user->assistant turn from Pi session entries,
 * keeping tool names & brief previews while omitting large file bodies.
 */
export function extractLatestTurnDigest(entries: SessionBranchEntryLike[]): TurnDigest | undefined {
  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "message" && e.message?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return undefined;

  const userEntry = entries[lastUserIdx];
  const userPrompt = extractTextFromContent(userEntry.message?.content).slice(0, 1200);
  if (!userPrompt) return undefined;

  const tools: TurnToolSummary[] = [];
  const toolById = new Map<string, TurnToolSummary>();
  let assistantReply = "";
  let lastEntryId = userEntry.id ?? String(lastUserIdx);

  for (let i = lastUserIdx + 1; i < entries.length; i++) {
    const e = entries[i];
    if (!e || e.type !== "message" || !e.message) continue;
    if (e.id) lastEntryId = e.id;

    if (e.message.role === "assistant") {
      const content = e.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block && typeof block === "object") {
            const rec = block as Record<string, unknown>;
            if (rec.type === "toolCall" && typeof rec.name === "string") {
              const args =
                rec.arguments && typeof rec.arguments === "object"
                  ? (rec.arguments as Record<string, unknown>)
                  : {};
              const target =
                typeof args.path === "string"
                  ? args.path
                  : typeof args.command === "string"
                    ? args.command.slice(0, 100)
                    : undefined;
              const summary: TurnToolSummary = { name: rec.name, target };
              tools.push(summary);
              if (typeof rec.id === "string" && rec.id) {
                toolById.set(rec.id, summary);
              }
            }
          }
        }
      }
      const text = extractTextFromContent(content);
      if (text) {
        assistantReply = text.slice(0, 1500);
      }
    } else if (e.message.role === "toolResult") {
      const text = extractTextFromContent(e.message.content);
      const isError = e.message.isError === true;
      const callId = typeof (e.message as { toolCallId?: unknown }).toolCallId === "string"
        ? (e.message as { toolCallId: string }).toolCallId
        : undefined;
      const matchedTool = (callId ? toolById.get(callId) : undefined) ?? tools[tools.length - 1];
      if (matchedTool) {
        matchedTool.isError = isError;
        if (isError && text) {
          matchedTool.preview = text.slice(0, 200);
        }
      }
    }
  }

  if (!assistantReply && tools.length === 0) return undefined;

  return {
    turnKey: `${userEntry.id ?? lastUserIdx}:${lastEntryId}`,
    userPrompt,
    assistantReply,
    tools: tools.slice(-20),
  };
}

/**
 * Zero-token local pre-filter before calling the side-channel advisor model:
 * - Requires `.agents-env.yaml` to exist (never runs in uninitialized repos)
 * - Respects `auto_update: false`
 * - Skips `/project-env` itself and trivial non-engineering chitchat
 */
export function shouldInspectTurn(cwd: string, digest: TurnDigest | undefined): boolean {
  if (!digest) return false;
  const gate = isAutoUpdateEnabled(cwd);
  if (!gate.initialized || !gate.enabled) return false;

  const prompt = digest.userPrompt.trim();
  if (!prompt || prompt.startsWith("/project-env")) return false;

  const hadEngineeringTool = digest.tools.some((t) => ENGINEERING_TOOLS.has(t.name));
  const hadPreferenceSignal = PREFERENCE_SIGNAL_REGEX.test(prompt);
  return hadEngineeringTool || hadPreferenceSignal;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function evaluateTurnForSuggestions(
  digest: TurnDigest,
  snapshot: RepoSnapshot,
  completer: ModelCompleter,
): Promise<SuggestionItem[]> {
  const payload = {
    project: {
      name: snapshot.existingConfig?.project?.name ?? snapshot.dirName,
      goal: snapshot.existingProjectGoal,
      memory_mode: snapshot.existingConfig?.memory?.mode ?? "disabled",
    },
    existing_skills: snapshot.existingSkills.map((s) => ({ name: s.name, summary: s.summary })),
    existing_rules: snapshot.existingRules.map((r) => ({
      name: r.name,
      title: r.title,
      trigger: r.trigger,
    })),
    latest_turn: {
      user_prompt: digest.userPrompt,
      tools: digest.tools,
      assistant_reply: digest.assistantReply,
    },
  };

  const raw = await completer.complete(
    ADVISOR_SYSTEM_PROMPT,
    `请评估以下已完成回合是否需要新增或更新 Skill / Rule：\n\n${JSON.stringify(payload, null, 2)}`,
  );

  let parsed: unknown;
  try {
    parsed = extractJsonFromText(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const obj = parsed as Record<string, unknown>;
  if (obj.should_propose !== true || !Array.isArray(obj.suggestions)) return [];

  const results: SuggestionItem[] = [];
  for (const item of obj.suggestions.slice(0, 2)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind === "skill" || rec.kind === "rule" ? rec.kind : undefined;
    const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
    const updatePlan = typeof rec.update_plan === "string" ? rec.update_plan.trim() : "";
    const verificationPlan =
      typeof rec.verification_plan === "string" ? rec.verification_plan.trim() : "";
    if (!kind || !reason || !updatePlan) continue;

    if (kind === "rule" && rec.rule_spec && typeof rec.rule_spec === "object") {
      const rs = rec.rule_spec as Record<string, unknown>;
      const id = typeof rs.id === "string" ? slugify(rs.id) : "";
      const title = typeof rs.title === "string" ? rs.title.trim() : "";
      const trigger = typeof rs.trigger === "string" ? rs.trigger.trim() : "";
      const summary = typeof rs.summary === "string" ? rs.summary.trim() : title;
      const guidelines = asStringArray(rs.guidelines);
      if (!id || !title || !trigger) continue;

      const targetPath = `.pi/rules/${id}.md`;
      const action: "create" | "update" = existsSync(join(snapshot.cwd, targetPath))
        ? "update"
        : "create";
      const ruleSpec: RuleSpec = { id, title, trigger, summary, guidelines };
      results.push({
        id: `rule:${id}`,
        kind: "rule",
        action,
        targetPath,
        reason,
        updatePlan,
        verificationPlan:
          verificationPlan || `校验 ${targetPath} 触发条件与 AGENTS.md 索引，下次触发同类场景核对生效。`,
        ruleSpec,
      });
    } else if (kind === "skill" && rec.skill_spec && typeof rec.skill_spec === "object") {
      const ss = rec.skill_spec as Record<string, unknown>;
      const name = typeof ss.name === "string" ? slugify(ss.name) : "";
      const description = typeof ss.description === "string" ? ss.description.trim() : "";
      const when_to_use =
        typeof ss.when_to_use === "string" ? ss.when_to_use.trim() : description;
      const steps = asStringArray(ss.steps);
      if (!name || !description) continue;

      const targetPath = `.pi/skills/${name}/SKILL.md`;
      const action: "create" | "update" = existsSync(join(snapshot.cwd, targetPath))
        ? "update"
        : "create";
      const skillSpec: CustomSkillSpec = { name, description, when_to_use, steps };
      results.push({
        id: `skill:${name}`,
        kind: "skill",
        action,
        targetPath,
        reason,
        updatePlan,
        verificationPlan:
          verificationPlan || `重载后确认 /skill:${name} 出现在可用列表并试跑一次核心步骤。`,
        skillSpec,
      });
    }
  }

  return results;
}

/**
 * Formats the compact 2-3 line post-reply suggestion card shown via CustomEntry (0 LLM context tokens).
 */
export function formatSuggestionCardLines(items: SuggestionItem[]): string[] {
  const lines: string[] = [
    `检测到 ${items.length} 条可沉淀的经验 / Skill / Rule 更新建议，是否需要更新？`,
  ];
  for (const item of items) {
    const verb = item.action === "create" ? "新增" : "更新";
    const label = item.kind === "rule" ? "Rule" : item.kind === "skill" ? "Skill" : "Memory";
    lines.push(`• ${verb} ${label} ${item.targetPath} — ${item.reason}`);
    if (item.lessonMeta) {
      lines.push(...formatLessonMetaLines(item.lessonMeta, "  "));
    }
    if (item.kind === "rule" && item.ruleSpec) {
      lines.push(`  内容预览：${item.ruleSpec.title}（触发条件：${item.ruleSpec.trigger}）`);
      for (const g of item.ruleSpec.guidelines) {
        lines.push(`    - ${g}`);
      }
    } else if (item.kind === "skill" && item.skillSpec) {
      lines.push(`  内容预览：${item.skillSpec.description}`);
      item.skillSpec.steps.forEach((step, idx) => {
        lines.push(`    ${idx + 1}. ${step}`);
      });
    } else if (item.kind === "memory" && item.memorySpec) {
      lines.push(`  内容预览（Basic Memory 库：${item.memorySpec.store} / 目录：${item.memorySpec.folder}）：`);
      for (const contentLine of item.memorySpec.content.split("\n")) {
        lines.push(`    ${contentLine}`);
      }
    }
    lines.push(`  更新方案：${item.updatePlan}`);
    lines.push(`  验证方案：${item.verificationPlan}`);
  }
  lines.push("→ 输入 `/project-env apply` 逐个查看完整内容/diff 并确认拍板，或 `/project-env dismiss` 忽略");
  return lines;
}

export function renderSuggestionContent(item: SuggestionItem): string | undefined {
  if (item.kind === "rule" && item.ruleSpec) {
    return renderRuleMarkdown(item.ruleSpec);
  }
  if (item.kind === "skill" && item.skillSpec) {
    return renderCustomSkill(item.skillSpec);
  }
  if (item.kind === "memory" && item.memorySpec) {
    return item.memorySpec.content;
  }
  return undefined;
}

/**
 * Runs deterministic post-write verification on an approved Skill or Rule.
 */
export function verifyArtifact(cwd: string, item: SuggestionItem): VerificationResult {
  const checks: string[] = [];
  const issues: string[] = [];

  if (item.kind === "memory") {
    if (item.memorySpec) {
      checks.push(`已通过审批写入 Basic Memory：${item.memorySpec.store}/${item.memorySpec.folder}/${item.memorySpec.slug}`);
    } else {
      issues.push("缺少 memorySpec，无法确认记忆写入目标");
    }
    return {
      targetPath: item.targetPath,
      ok: issues.length === 0,
      checks,
      issues,
      manualCheck: item.verificationPlan,
    };
  }

  const absPath = join(cwd, item.targetPath);

  if (!existsSync(absPath)) {
    return {
      targetPath: item.targetPath,
      ok: false,
      checks,
      issues: [`文件不存在：${item.targetPath}`],
      manualCheck: item.verificationPlan,
    };
  }

  const content = readFileSync(absPath, "utf8");
  checks.push(`文件已落盘：${item.targetPath}`);

  if (item.kind === "rule") {
    if (/^#\s+.+/m.test(content)) checks.push("包含规则标题");
    else issues.push("缺少一级标题 (# 标题)");

    if (/^-\s*触发条件[:：]\s*.+/m.test(content)) checks.push("包含触发条件");
    else issues.push("缺少 `- 触发条件：` 字段");

    const agentsPath = join(cwd, "AGENTS.md");
    if (existsSync(agentsPath) && readFileSync(agentsPath, "utf8").includes(item.targetPath)) {
      checks.push("AGENTS.md 已索引该规则路径");
    } else {
      issues.push("AGENTS.md 尚未包含该规则路径");
    }

    const runtimeSection = buildRuntimePromptSection(cwd);
    if (runtimeSection && runtimeSection.includes(item.targetPath)) {
      checks.push("before_agent_start 运行时路由已收录");
    } else {
      issues.push("before_agent_start 运行时路由未收录该规则");
    }
  } else {
    const validation = validateSkillMarkdown(content);
    if (validation.ok) {
      checks.push(`Skill YAML frontmatter 合法（name=${validation.name}）`);
    } else {
      issues.push(...validation.issues);
    }
  }

  return {
    targetPath: item.targetPath,
    ok: issues.length === 0,
    checks,
    issues,
    manualCheck: item.verificationPlan,
  };
}

export interface ApplySuggestionsResult {
  applied: string[];
  skipped: string[];
  verifications: VerificationResult[];
  hasFileChanges: boolean;
}

/**
 * Walks through each pending suggestion one by one for explicit human approval,
 * writes approved items, refreshes AGENTS.md rule index, and runs deterministic verification.
 */
export async function applySuggestionsOneByOne(
  cwd: string,
  items: SuggestionItem[],
  ui: UIHandler,
  options: { writeMemory?: (spec: MemoryLessonSpec) => Promise<void> | void } = {},
): Promise<ApplySuggestionsResult> {
  const applied: string[] = [];
  const skipped: string[] = [];
  const verifications: VerificationResult[] = [];
  let rulesChanged = false;

  const overviewLines =
    items.length > 1
      ? [
          `全部待审批项 (${items.length})：`,
          ...items.map(
            (it, idx) =>
              `  ${idx + 1}. [${it.action === "create" ? "新增" : "更新"}] ${it.targetPath} — ${it.reason}`,
          ),
          "",
        ]
      : [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const nextContent = renderSuggestionContent(item);
    if (!nextContent) {
      skipped.push(item.targetPath);
      continue;
    }

    // Pre-publish validation: never allow invalid Skill YAML/content to be published into .pi/skills/.
    if (item.kind === "skill") {
      const preCheck = validateSkillMarkdown(nextContent);
      if (!preCheck.ok) {
        skipped.push(item.targetPath);
        verifications.push({
          targetPath: item.targetPath,
          ok: false,
          checks: [],
          issues: preCheck.issues,
          manualCheck: item.verificationPlan,
        });
        continue;
      }
    }
    const isMemory = item.kind === "memory";
    const absPath = isMemory ? "" : join(cwd, item.targetPath);
    const current = !isMemory && existsSync(absPath) ? readFileSync(absPath, "utf8") : undefined;
    const preview =
      current !== undefined
        ? createLineDiff(item.targetPath, current, nextContent)
        : nextContent;

    const verb = item.action === "create" ? "新增" : "更新";
    const kindLabel = item.kind === "rule" ? "Rule" : item.kind === "skill" ? "Skill" : "Memory";
    const previewLines = [
      ...overviewLines,
      `当前审批：第 ${i + 1}/${items.length} 项 — ${verb} ${kindLabel} ${item.targetPath}`,
      `原因：${item.reason}`,
      ...(item.lessonMeta ? formatLessonMetaLines(item.lessonMeta, "") : []),
      `更新方案：${item.updatePlan}`,
      `验证方案：${item.verificationPlan}`,
      current !== undefined ? "--- 完整变更差异 (diff) ---" : "--- 拟创建完整内容 ---",
      ...preview.split("\n"),
    ];

    let approved = false;
    if (ui.hasUI) {
      ui.showPreview?.(
        `[project-env] [${i + 1}/${items.length}] 建议${verb} ${kindLabel}：${item.targetPath}`,
        previewLines,
      );
      approved = await ui.confirm(
        `[${i + 1}/${items.length}] 批准${verb} ${item.targetPath}？`,
        previewLines.join("\n"),
      );
    }
    if (!approved) {
      skipped.push(item.targetPath);
      continue;
    }

    if (isMemory && item.memorySpec) {
      const writer = options.writeMemory ?? writeMemoryLessonWithCli;
      await writer(item.memorySpec);
      applied.push(item.targetPath);
    } else {
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, nextContent, "utf8");
      applied.push(item.targetPath);
      if (item.kind === "rule") {
        rulesChanged = true;
      }
    }
  }

  // Sync AGENTS.md rule index whenever any rule was approved and written.
  if (rulesChanged) {
    const snapshot = scanRepository(cwd);
    if (snapshot.existingConfig) {
      const parentSetting = snapshot.existingConfig.project.parent;
      const parentInfo =
        parentSetting && parentSetting !== "auto"
          ? inspectParentDir(cwd, resolve(cwd, parentSetting))
          : parentSetting === "auto"
            ? undefined
            : snapshot.detectedParent;

      const rules: RuleIndexEntry[] = scanRulesInDir(cwd).map((r) => ({
        name: r.name,
        path: r.path,
        trigger: r.trigger || `涉及「${r.title || r.name}」相关任务`,
      }));

      const block = renderAgentsManagedBlock({
        cwd,
        config: snapshot.existingConfig,
        projectGoal: snapshot.existingProjectGoal,
        parentPath: parentSetting,
        parentInfo,
        requirements: snapshot.existingAgentsRequirements,
        rules,
      });
      writeIfChanged(cwd, "AGENTS.md", mergeAgentsMd(snapshot.existingAgentsMd, block));
    }
  }

  for (const item of items) {
    if (applied.includes(item.targetPath)) {
      verifications.push(verifyArtifact(cwd, item));
    }
  }

  return {
    applied,
    skipped,
    verifications,
    hasFileChanges: applied.length > 0,
  };
}

/**
 * Checks whether a tool target path falls inside `.pi/skills/` or `.pi/rules/` of `cwd`.
 */
export function isProtectedSkillOrRulePath(cwd: string, rawPath: string | undefined): string | undefined {
  if (!rawPath || !rawPath.trim()) return undefined;
  const absCwd = resolve(cwd);
  const absTarget = resolve(absCwd, rawPath.trim());
  const rel = relative(absCwd, absTarget).split("\\").join("/");
  if (rel.startsWith(".pi/skills/") || rel === ".pi/skills" || rel.startsWith(".pi/rules/") || rel === ".pi/rules") {
    return rel;
  }
  return undefined;
}


const READ_ONLY_SINGLE_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "rg",
  "grep",
  "stat",
  "wc",
  "file",
  "pwd",
  "tree",
  "sort",
  "uniq",
  "cut",
  "tr",
]);

/** Git subcommands that never mutate working-tree files under `.pi/skills/` or `.pi/rules/`. */
const NON_MODIFYING_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "ls-files",
  "show",
  "add",
  "check-ignore",
  "blame",
  "rev-parse",
]);

const GIT_FLAGS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

function extractGitSubcommand(tokens: string[]): string | undefined {
  let i = 1;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === "--") return undefined;
    if (GIT_FLAGS_WITH_VALUE.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      i += 1;
      continue;
    }
    return tok;
  }
  return undefined;
}

/**
 * Splits a shell string on unquoted statement separators (`\n`, `;`, `&&`, `||`)
 * so each statement referencing `.pi/skills` or `.pi/rules` can be evaluated independently.
 */
function splitShellStatements(command: string): string[] {
  const statements: string[] = [];
  let cur = "";
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      cur += ch + command[i + 1];
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";") {
      if (cur.trim()) statements.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
      if (cur.trim()) statements.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) statements.push(cur.trim());
  return statements;
}

/** Splits a single statement on unquoted single `|` pipes. */
function splitShellPipeline(statement: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i];
    if (ch === "\\" && quote !== "'" && i + 1 < statement.length) {
      cur += ch + statement[i + 1];
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "|" && statement[i + 1] !== "|") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function hasUnsafeShellSyntax(segment: string): boolean {
  // Strip harmless stderr-only redirections (`2>/dev/null`, `2>&1`) before checking for I/O redirections.
  const withoutHarmlessStderr = segment
    .replace(/(?:^|\s)2>\s*\/dev\/null(?=\s|$)/g, " ")
    .replace(/(?:^|\s)2>&1(?=\s|$)/g, " ");
  return /[><&`\n\r]|\$\(/.test(withoutHarmlessStderr);
}

function isSafeNonModifyingSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return true;
  if (hasUnsafeShellSyntax(trimmed)) {
    return false;
  }
  // Drop harmless stderr redirections before tokenizing command head/args.
  const cleaned = trimmed
    .replace(/(?:^|\s)2>\s*\/dev\/null(?=\s|$)/g, " ")
    .replace(/(?:^|\s)2>&1(?=\s|$)/g, " ")
    .trim();
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;

  // Skip leading env assignments like `LC_ALL=C ls ...`
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx++;
  }
  const cmdTokens = tokens.slice(idx);
  if (cmdTokens.length === 0) return false;

  const head = cmdTokens[0];
  if (READ_ONLY_SINGLE_COMMANDS.has(head)) {
    return true;
  }
  if (head === "find") {
    return !cmdTokens.some(
      (t) => t === "-delete" || t === "-exec" || t === "-execdir" || t === "-ok" || t === "-okdir",
    );
  }
  if (head === "git") {
    const sub = extractGitSubcommand(cmdTokens);
    return Boolean(sub && NON_MODIFYING_GIT_SUBCOMMANDS.has(sub));
  }
  return false;
}

function isSafeNonModifyingStatement(statement: string): boolean {
  const segments = splitShellPipeline(statement);
  if (segments.length === 0) return true;
  return segments.every((seg) => isSafeNonModifyingSegment(seg));
}

function findProtectedTargetsInStatement(cwd: string, statement: string): string[] {
  const normalized = statement.replace(/\\/g, "/");
  const candidateRegex = /[A-Za-z0-9._~/-]*\.pi\/(?:skills|rules)(?:\/[A-Za-z0-9._/-]*)?/g;
  const targets = new Set<string>();
  const home = homedir();

  let match: RegExpExecArray | null;
  while ((match = candidateRegex.exec(normalized)) !== null) {
    let raw = match[0];
    if (raw.startsWith("~/")) {
      raw = join(home, raw.slice(2));
    }
    const protectedRel = isProtectedSkillOrRulePath(cwd, raw);
    if (!protectedRel) continue;
    if (protectedRel === ".pi/skills" || protectedRel.startsWith(".pi/skills/")) {
      targets.add(".pi/skills");
    } else if (protectedRel === ".pi/rules" || protectedRel.startsWith(".pi/rules/")) {
      targets.add(".pi/rules");
    }
  }

  return [...targets];
}

/**
 * Best-effort application-layer detection of bash commands that explicitly reference
 * current-repo `.pi/skills` or `.pi/rules` in any non-read-only / potentially modifying statement.
 *
 * - Evaluates compound/multiline commands statement-by-statement so harmless statements
 *   (e.g. `ls -la .pi/rules/ 2>/dev/null`, `ls .pi/rules/ | head`, `git add .pi/rules/...`,
 *   `git -C ... status`) do not trigger false-positive approval prompts.
 * - Resolves absolute paths against `cwd` so references to another repo's `.pi/` do not collide.
 *
 * NOTE: This is NOT an OS-level sandbox or execution-isolation boundary. Obfuscated shell paths,
 * variable expansion, or external scripts that indirectly write to `.pi/` cannot be reliably
 * decided by command-string inspection alone.
 */
export function detectProtectedBashCommand(
  cwd: string,
  command: string | undefined,
): { targets: string[] } | undefined {
  if (!command || !command.trim()) return undefined;

  const flaggedTargets = new Set<string>();
  const statements = splitShellStatements(command);

  for (const stmt of statements) {
    const stmtTargets = findProtectedTargetsInStatement(cwd, stmt);
    if (stmtTargets.length === 0) continue;
    if (isSafeNonModifyingStatement(stmt)) continue;
    for (const t of stmtTargets) {
      flaggedTargets.add(t);
    }
  }

  if (flaggedTargets.size === 0) return undefined;
  return { targets: [...flaggedTargets] };
}
