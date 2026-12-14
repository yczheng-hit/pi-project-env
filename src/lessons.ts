import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { slugify } from "./config.js";
import { isMemoryReady } from "./templates.js";
import type {
  CustomSkillSpec,
  LessonCandidate,
  LessonHandoffPayload,
  LessonRecurrenceDiagnosis,
  MemoryLessonSpec,
  RepoSnapshot,
  RuleSpec,
  SuggestionItem,
} from "./types.js";

export const PROJECT_ENV_LESSON_EVENT = "project-env:lesson-candidates";

export interface LessonIngestionResult {
  suggestions: SuggestionItem[];
  heldUnverified: LessonCandidate[];
  automatedCheckNotes: LessonCandidate[];
  warnings: string[];
}

const DIAGNOSIS_LABELS: Record<LessonRecurrenceDiagnosis, string> = {
  none: "首次发现",
  not_recalled: "同类复发原因：没有召回（需补强触发关键词或召回路径）",
  vague_rule: "同类复发原因：规则含糊（需将既有规则改成明确可执行的短检查）",
  not_executed: "同类复发原因：没有执行（需强化执行节点或升级为自动检查/测试）",
  stale_rule: "同类复发原因：规则过时（需更新或替换过时表述与冲突条目）",
};

export function formatDiagnosisLabel(diag?: LessonRecurrenceDiagnosis): string {
  return DIAGNOSIS_LABELS[diag ?? "none"] ?? DIAGNOSIS_LABELS.none;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

export function resolveWritableMemoryTarget(
  cwd: string,
  snapshot: RepoSnapshot,
): { store: string; command: string[]; source: "project-env" | "basic-memory-pi" } | undefined {
  if (snapshot.existingConfig && isMemoryReady(snapshot.existingConfig) && snapshot.existingConfig.memory?.write_store) {
    const cli = (process.env.PI_PROJECT_ENV_BASIC_MEMORY_BIN?.trim() || "basic-memory").split(/\s+/);
    return {
      store: snapshot.existingConfig.memory.write_store,
      command: cli,
      source: "project-env",
    };
  }

  // Respect existing `.pi/basic-memory.json` (read-only lookup; never migrate or alter files).
  let current = resolve(cwd);
  while (true) {
    const bmConfigPath = join(current, ".pi", "basic-memory.json");
    if (existsSync(bmConfigPath)) {
      try {
        const parsed = JSON.parse(readFileSync(bmConfigPath, "utf8")) as Record<string, unknown>;
        const store =
          (typeof parsed.projectId === "string" && parsed.projectId.trim()) ||
          (typeof parsed.project_id === "string" && parsed.project_id.trim()) ||
          (typeof parsed.project === "string" && parsed.project.trim()) ||
          undefined;
        if (store) {
          const rawCmd = Array.isArray(parsed.bmCommand)
            ? parsed.bmCommand
            : Array.isArray(parsed.bm_command)
              ? parsed.bm_command
              : undefined;
          const command =
            rawCmd && rawCmd.length > 0 && rawCmd.every((x) => typeof x === "string" && x.trim())
              ? (rawCmd as string[]).map((x) => expandHome(x.trim()))
              : [
                  expandHome(
                    (typeof parsed.bmPath === "string" && parsed.bmPath.trim()) ||
                      (typeof parsed.bm_path === "string" && parsed.bm_path.trim()) ||
                      "bm",
                  ),
                ];
          return { store, command, source: "basic-memory-pi" };
        }
      } catch {
        return undefined;
      }
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return undefined;
}

function normalizeTokens(text: string): Set<string> {
  const out = new Set<string>();
  const ascii = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  for (const t of ascii) out.add(t);
  const cjk = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjk) {
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

function tokenOverlapCount(a: Set<string>, b: Set<string>): number {
  let count = 0;
  for (const token of a) {
    if (b.has(token)) count += 1;
  }
  return count;
}

function findMatchingRule(
  candidate: LessonCandidate,
  snapshot: RepoSnapshot,
): RepoSnapshot["existingRules"][number] | undefined {
  if (candidate.relatedExisting) {
    const normalized = candidate.relatedExisting.replace(/^\.?\//, "");
    const direct = snapshot.existingRules.find(
      (r) => r.path === normalized || `.pi/rules/${r.name}.md` === normalized || r.name === normalized,
    );
    if (direct) return direct;
  }

  const candidateSlug = slugify(candidate.slug || candidate.title);
  if (candidateSlug) {
    const bySlug = snapshot.existingRules.find((r) => r.name === candidateSlug);
    if (bySlug) return bySlug;
  }

  const queryTokens = normalizeTokens(`${candidate.title} ${candidate.applicability} ${candidate.problem}`);
  let best: { rule: RepoSnapshot["existingRules"][number]; hits: number } | undefined;
  for (const rule of snapshot.existingRules) {
    const ruleTokens = normalizeTokens(`${rule.name} ${rule.title ?? ""} ${rule.trigger ?? ""}`);
    const hits = tokenOverlapCount(queryTokens, ruleTokens);
    if (hits >= 3 && (!best || hits > best.hits)) {
      best = { rule, hits };
    }
  }
  return best?.rule;
}

function findMatchingSkill(
  candidate: LessonCandidate,
  snapshot: RepoSnapshot,
): RepoSnapshot["existingSkills"][number] | undefined {
  if (candidate.relatedExisting) {
    const normalized = candidate.relatedExisting.replace(/^\.?\//, "");
    const direct = snapshot.existingSkills.find(
      (s) => s.path === normalized || s.name === normalized,
    );
    if (direct) return direct;
  }

  const candidateSlug = slugify(candidate.slug || candidate.title);
  if (candidateSlug) {
    const bySlug = snapshot.existingSkills.find((s) => s.name === candidateSlug);
    if (bySlug) return bySlug;
  }

  const queryTokens = normalizeTokens(`${candidate.title} ${candidate.applicability}`);
  for (const skill of snapshot.existingSkills) {
    const skillTokens = normalizeTokens(`${skill.name} ${skill.summary ?? ""}`);
    if (tokenOverlapCount(queryTokens, skillTokens) >= 3) {
      return skill;
    }
  }
  return undefined;
}

function parseExistingRuleMarkdown(absPath: string, fallbackId: string): RuleSpec {
  const raw = readFileSync(absPath, "utf8");
  const title = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallbackId;
  const trigger = raw.match(/^-\s*触发条件[:：]\s*(.+)$/m)?.[1]?.trim() || "";
  const summary = raw.match(/^-\s*规则摘要[:：]\s*(.+)$/m)?.[1]?.trim() || title;
  const sectionMatch = raw.match(/##\s*具体要求\s*\n([\s\S]*)$/);
  const guidelines = (sectionMatch?.[1] ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
  return { id: fallbackId, title, trigger, summary, guidelines };
}

function buildUpdatedRuleSpec(
  cwd: string,
  existing: RepoSnapshot["existingRules"][number],
  candidate: LessonCandidate,
): RuleSpec {
  const absPath = join(cwd, existing.path);
  const current = existsSync(absPath)
    ? parseExistingRuleMarkdown(absPath, existing.name)
    : {
        id: existing.name,
        title: existing.title || candidate.title,
        trigger: existing.trigger || candidate.applicability,
        summary: candidate.cause,
        guidelines: [],
      };

  const guidelines = [...current.guidelines];
  const nextLine = candidate.nextAction.trim();
  const alreadyPresent = guidelines.some(
    (g) => g.toLowerCase() === nextLine.toLowerCase() || g.includes(nextLine),
  );
  if (nextLine && !alreadyPresent) {
    if (candidate.recurrenceDiagnosis === "stale_rule") {
      guidelines.push(`[更新替代过时条目] ${nextLine}`);
    } else if (candidate.recurrenceDiagnosis === "vague_rule") {
      guidelines.push(`[明确检查项] ${nextLine}`);
    } else {
      guidelines.push(nextLine);
    }
  }

  let trigger = current.trigger || candidate.applicability;
  if (
    candidate.recurrenceDiagnosis === "not_recalled" &&
    candidate.applicability &&
    !trigger.includes(candidate.applicability)
  ) {
    trigger = `${trigger}；${candidate.applicability}`;
  }

  return {
    id: existing.name,
    title: current.title || candidate.title,
    trigger,
    summary: current.summary || candidate.cause,
    guidelines,
  };
}

export function renderMemoryLessonMarkdown(candidate: LessonCandidate, dateIso: string): string {
  const date = dateIso.slice(0, 10);
  const diag = formatDiagnosisLabel(candidate.recurrenceDiagnosis);
  return [
    "---",
    `title: ${candidate.title}`,
    `date: ${date}`,
    `status: ${candidate.status}`,
    "type: lesson",
    "tags: [lesson, btw, project-env]",
    "---",
    "",
    `# ${candidate.title}`,
    "",
    `- 状态：${candidate.status === "confirmed" ? "已确认" : "待验证"}`,
    `- 日期：${date}`,
    `- 适用场景：${candidate.applicability}`,
    `- 复发诊断：${diag}`,
    ...(candidate.relatedExisting ? [`- 关联已有经验：${candidate.relatedExisting}`] : []),
    "",
    "## 发生的问题",
    candidate.problem,
    "",
    "## 核实证据",
    candidate.evidence,
    "",
    "## 原因",
    candidate.cause,
    "",
    "## 下次动作",
    candidate.nextAction,
    "",
    "## 验证方法",
    candidate.verification,
    "",
  ].join("\n");
}

function hasCompleteConfirmedFields(c: LessonCandidate): boolean {
  const nonPlaceholder = (value: string) =>
    Boolean(value && value.trim() && !value.trim().startsWith("（待"));
  return (
    c.status === "confirmed" &&
    nonPlaceholder(c.problem) &&
    nonPlaceholder(c.evidence) &&
    nonPlaceholder(c.cause) &&
    nonPlaceholder(c.applicability) &&
    nonPlaceholder(c.nextAction) &&
    nonPlaceholder(c.verification)
  );
}

/**
 * Ingests structured lesson candidates handed off from BTW into project-env's
 * existing suggestion queue (reusing `/project-env apply` preview & approval).
 *
 * Guarantees:
 * - Unverified hypotheses/critiques/unadopted advice NEVER upgrade into formal Rules/Skills.
 * - Existing Rules/Skills are matched & updated instead of blindly duplicated.
 * - Recurrence diagnoses (`not_recalled` / `vague_rule` / `not_executed` / `stale_rule`) are preserved.
 */
export function ingestLessonCandidates(
  cwd: string,
  payload: LessonHandoffPayload,
  snapshot: RepoSnapshot,
): LessonIngestionResult {
  const suggestions: SuggestionItem[] = [];
  const heldUnverified: LessonCandidate[] = [];
  const automatedCheckNotes: LessonCandidate[] = [];
  const warnings: string[] = [];
  const createdAt = payload.createdAt || new Date().toISOString();

  for (const candidate of payload.candidates ?? []) {
    if (!hasCompleteConfirmedFields(candidate)) {
      heldUnverified.push({ ...candidate, status: "unverified" });
      continue;
    }

    const diagNote =
      candidate.recurrenceDiagnosis && candidate.recurrenceDiagnosis !== "none"
        ? `（${formatDiagnosisLabel(candidate.recurrenceDiagnosis)}）`
        : "";

    if (candidate.recommendedTarget === "check_or_test") {
      automatedCheckNotes.push(candidate);
      continue;
    }

    if (candidate.recommendedTarget === "memory") {
      const target = resolveWritableMemoryTarget(cwd, snapshot);
      if (!target) {
        warnings.push(
          `教训「${candidate.title}」建议沉淀为 Memory，但当前未检测到可用 Basic Memory 写库（未擅自修改配置）。`,
        );
        continue;
      }
      const slug = slugify(candidate.slug || candidate.title) || "lesson-note";
      const folder = "lessons";
      const targetPath = `memory:${target.store}/${folder}/${slug}.md`;
      const action: "create" | "update" = candidate.relatedExisting ? "update" : "create";
      const memorySpec: MemoryLessonSpec = {
        store: target.store,
        command: target.command,
        folder,
        title: candidate.title,
        slug,
        tags: ["lesson", "btw", "confirmed"],
        content: renderMemoryLessonMarkdown(candidate, createdAt),
      };
      suggestions.push({
        id: `memory:${slug}`,
        kind: "memory",
        action,
        targetPath,
        reason: `${candidate.problem}${diagNote}`,
        updatePlan: `${action === "update" ? "更新已有记忆条目" : "写入 Basic Memory 经验条目"}（${target.store}/${folder}）`,
        verificationPlan: candidate.verification,
        memorySpec,
        lessonMeta: candidate,
      });
      continue;
    }

    if (candidate.recommendedTarget === "skill") {
      const matched = findMatchingSkill(candidate, snapshot);
      const name = matched?.name || slugify(candidate.slug || candidate.title) || "lesson-workflow";
      const targetPath = matched?.path || `.pi/skills/${name}/SKILL.md`;
      const action: "create" | "update" = matched ? "update" : "create";
      const steps = candidate.nextAction
        .split(/\n+|；|;/)
        .map((s) => s.replace(/^\d+[.)、]\s*/, "").trim())
        .filter(Boolean);
      const skillSpec: CustomSkillSpec = {
        name,
        description: candidate.title,
        when_to_use: candidate.applicability,
        steps: steps.length > 0 ? steps : [candidate.nextAction],
      };
      suggestions.push({
        id: `skill:${name}`,
        kind: "skill",
        action,
        targetPath,
        reason: `${candidate.problem}${diagNote}`,
        updatePlan: matched
          ? `查重命中已有 Skill ${targetPath}，优先更新而非重复新增。`
          : `新增经验证的可重复 Skill ${targetPath}。`,
        verificationPlan: candidate.verification,
        skillSpec,
        lessonMeta: candidate,
      });
      continue;
    }

    // Default formal target: "rule"
    const matchedRule = findMatchingRule(candidate, snapshot);
    const id = matchedRule?.name || slugify(candidate.slug || candidate.title) || "lesson-rule";
    const targetPath = matchedRule?.path || `.pi/rules/${id}.md`;
    const action: "create" | "update" = matchedRule ? "update" : "create";
    const ruleSpec: RuleSpec = matchedRule
      ? buildUpdatedRuleSpec(cwd, matchedRule, candidate)
      : {
          id,
          title: candidate.title,
          trigger: candidate.applicability,
          summary: candidate.cause,
          guidelines: [candidate.nextAction],
        };

    suggestions.push({
      id: `rule:${id}`,
      kind: "rule",
      action,
      targetPath,
      reason: `${candidate.problem}${diagNote}`,
      updatePlan: matchedRule
        ? `查重命中已有规则 ${targetPath}，优先更新/消除冲突与过时表述，不重复追加。`
        : `新增条件明确的短检查规则 ${targetPath}。`,
      verificationPlan: candidate.verification,
      ruleSpec,
      lessonMeta: candidate,
    });
  }

  return { suggestions, heldUnverified, automatedCheckNotes, warnings };
}

export function formatLessonMetaLines(meta: LessonCandidate, indent = "  "): string[] {
  return [
    `${indent}状态：${meta.status === "confirmed" ? "已确认" : "待验证"} | 沉淀建议：${meta.recommendedTarget}`,
    `${indent}发生的问题：${meta.problem}`,
    `${indent}证据：${meta.evidence}`,
    `${indent}原因：${meta.cause}`,
    `${indent}适用场景：${meta.applicability}`,
    `${indent}下次动作：${meta.nextAction}`,
    `${indent}验证方法：${meta.verification}`,
    ...(meta.recurrenceDiagnosis && meta.recurrenceDiagnosis !== "none"
      ? [`${indent}${formatDiagnosisLabel(meta.recurrenceDiagnosis)}`]
      : []),
    ...(meta.relatedExisting ? [`${indent}查重/关联已有经验：${meta.relatedExisting}`] : []),
  ];
}

export function formatLessonHandoffCardLines(
  result: LessonIngestionResult,
  baseSuggestionLines: string[],
): string[] {
  const lines: string[] = [];
  if (result.suggestions.length > 0) {
    lines.push(...baseSuggestionLines);
  } else {
    lines.push("收到来自 BTW 的教训候选，本次无可升级为正式 Rule/Skill/Memory 的已确认条目。");
  }

  if (result.heldUnverified.length > 0) {
    lines.push("");
    lines.push(
      `暂不升级为正式规则（${result.heldUnverified.length} 条待验证/探索假设，未加入自动规则队列）：`,
    );
    for (const item of result.heldUnverified) {
      lines.push(`• [待验证] ${item.title}`);
      lines.push(...formatLessonMetaLines(item, "    "));
    }
  }

  if (result.automatedCheckNotes.length > 0) {
    lines.push("");
    lines.push(
      `建议沉淀为自动检查/测试（${result.automatedCheckNotes.length} 条，能由程序明确判定，无需堆砌文字规则）：`,
    );
    for (const item of result.automatedCheckNotes) {
      lines.push(`• [自动检查/测试] ${item.title}`);
      lines.push(...formatLessonMetaLines(item, "    "));
    }
  }

  for (const warning of result.warnings) {
    lines.push(`⚠ ${warning}`);
  }

  return lines;
}

/**
 * Writes an explicitly human-approved Memory lesson to Basic Memory via CLI (`tool write`).
 * Never invokes shell execution and is ONLY called after `ui.confirm` returns true.
 */
export async function writeMemoryLessonWithCli(spec: MemoryLessonSpec): Promise<void> {
  const [cmd, ...prefix] = spec.command;
  if (!cmd) throw new Error("Basic Memory CLI command is not configured.");

  const args = [
    ...prefix,
    "tool",
    "write",
    "--json",
    "--title",
    spec.title,
    "--directory",
    spec.folder,
    "--note-type",
    "lesson",
    ...spec.tags.flatMap((t) => ["--tags", t]),
    "--overwrite",
    "--project",
    spec.store,
    "--local",
  ];

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        rejectPromise(
          new Error(Buffer.concat(stderr).toString("utf8").trim() || `bm tool write exited with ${code}`),
        );
      }
    });
    child.stdin.end(spec.content);
  });
}
