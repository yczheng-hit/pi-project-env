import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AGENTS_BEGIN_MARKER, AGENTS_END_MARKER, inspectTemplateFile } from "./templates.js";
import type { ConflictDetail, UIHandler } from "./types.js";

/**
 * Merges the plugin-managed marker section into AGENTS.md while keeping
 * all human-written content outside the markers untouched.
 */
export function mergeAgentsMd(existing: string | undefined, managedBlock: string): string {
  if (!existing || existing.trim().length === 0) {
    return `# AGENTS.md\n\n${managedBlock}\n`;
  }

  const beginIdx = existing.indexOf(AGENTS_BEGIN_MARKER);
  const endIdx = existing.indexOf(AGENTS_END_MARKER);

  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = existing.slice(0, beginIdx);
    const after = existing.slice(endIdx + AGENTS_END_MARKER.length);
    return `${before}${managedBlock}${after}`;
  }

  // Existing human AGENTS.md without markers: preserve all content and append managed block.
  const trimmedEnd = existing.replace(/\s+$/, "");
  return `${trimmedEnd}\n\n${managedBlock}\n`;
}

/**
 * Produces a concise unified-style line diff between current and incoming text.
 */
export function createLineDiff(relPath: string, current: string, incoming: string): string {
  const a = current.split("\n");
  const b = incoming.split("\n");
  const m = a.length;
  const n = b.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const ops: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push(` ${a[i]}`);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push(`-${a[i]}`);
      i++;
    } else {
      ops.push(`+${b[j]}`);
      j++;
    }
  }
  while (i < m) {
    ops.push(`-${a[i++]}`);
  }
  while (j < n) {
    ops.push(`+${b[j++]}`);
  }

  const header = [`--- current/${relPath}`, `+++ incoming/${relPath}`];
  return [...header, ...ops].join("\n");
}

export interface WriteOutcome {
  status: "created" | "updated" | "preserved" | "skipped";
  conflict?: ConflictDetail;
  pendingMessage?: string;
}

export interface ApplyTemplateOptions {
  /** When true and UI is available, require explicit per-item human approval before creating or updating. */
  requireApproval?: boolean;
  reason?: string;
  verificationPlan?: string;
  /** Optional overview of all planned Skill/Rule items so the user sees the full list during per-item approval. */
  overviewLines?: string[];
}

/**
 * Writes a template-managed Skill or Rule file safely without an external hash table:
 * - Byte-identical content -> zero-change preserve
 * - User-owned file (no explicit template marker) -> skip & preserve
 * - Missing file or untouched template -> when requireApproval && ui.hasUI, show proposal + diff + verification plan for per-item approval; otherwise write cleanly without false conflict
 * - Manually modified template (inline signature mismatch) -> show diff, keep current file by default, let user choose
 */
export async function applyTemplateFile(
  cwd: string,
  relPath: string,
  nextContent: string,
  ui: UIHandler,
  options: ApplyTemplateOptions = {},
): Promise<WriteOutcome> {
  const absPath = join(cwd, relPath);
  if (!existsSync(absPath)) {
    if (options.requireApproval && ui.hasUI) {
      const previewLines = [
        ...(options.overviewLines ?? []),
        ...(options.reason ? [`原因：${options.reason}`] : []),
        ...(options.verificationPlan ? [`验证方案：${options.verificationPlan}`] : []),
        "--- 拟创建完整内容 ---",
        ...nextContent.split("\n"),
      ];
      ui.showPreview?.(`[project-env] 建议新增 ${relPath}`, previewLines);
      const ok = await ui.confirm(
        `批准新增 ${relPath}？`,
        previewLines.join("\n"),
      );
      if (!ok) {
        return { status: "skipped" };
      }
    }
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, nextContent, "utf8");
    return { status: "created" };
  }

  const current = readFileSync(absPath, "utf8");
  if (current === nextContent) {
    return { status: "preserved" };
  }

  const kind = inspectTemplateFile(current);

  // User-owned file without explicit template marker: skip and preserve.
  if (kind === "user_owned") {
    return { status: "preserved" };
  }

  // Untouched plugin template: normal config/template upgrade (ask approval if requested, never flag false conflict).
  if (kind === "untouched_template") {
    if (options.requireApproval && ui.hasUI) {
      const diff = createLineDiff(relPath, current, nextContent);
      const previewLines = [
        ...(options.overviewLines ?? []),
        ...(options.reason ? [`原因：${options.reason}`] : []),
        ...(options.verificationPlan ? [`验证方案：${options.verificationPlan}`] : []),
        "--- 完整变更差异 (diff) ---",
        ...diff.split("\n"),
      ];
      ui.showPreview?.(`[project-env] 建议更新 ${relPath}`, previewLines);
      const ok = await ui.confirm(
        `批准更新 ${relPath}？`,
        previewLines.join("\n"),
      );
      if (!ok) {
        return { status: "preserved" };
      }
    }
    writeFileSync(absPath, nextContent, "utf8");
    return { status: "updated" };
  }

  // Manually modified template file -> genuine conflict! Show diff and preserve by default.
  const diff = createLineDiff(relPath, current, nextContent);
  if (ui.hasUI) {
    ui.showPreview?.(`[project-env] 文件修改冲突：${relPath}`, diff.split("\n"));
    ui.notify(`检测到文件修改冲突：${relPath}（完整 diff 已显示在上方卡片）`, "warning");
    const optKeep = `保留当前文件 (${relPath})`;
    const optOverwrite = `覆盖为最新模板 (${relPath})`;
    const choice = await ui.select(`文件 ${relPath} 包含本地修改且与新模板存在差异，请选择：`, [
      optKeep,
      optOverwrite,
    ]);
    if (choice === optOverwrite) {
      writeFileSync(absPath, nextContent, "utf8");
      return {
        status: "updated",
        conflict: { path: relPath, diff, resolution: "overwritten" },
      };
    }
    return {
      status: "preserved",
      conflict: { path: relPath, diff, resolution: "kept" },
    };
  }

  return {
    status: "preserved",
    conflict: { path: relPath, diff, resolution: "pending" },
    pendingMessage: `文件 ${relPath} 存在本地修改冲突，已保留当前文件等待确认。`,
  };
}

export interface RemoveOutcome {
  status: "removed" | "preserved" | "missing";
  pendingMessage?: string;
}

function cleanupEmptySkillDir(absPath: string): void {
  if (!absPath.endsWith("SKILL.md")) return;
  const parent = dirname(absPath);
  try {
    if (existsSync(parent) && readdirSync(parent).length === 0) {
      rmdirSync(parent);
    }
  } catch {
    // ignore cleanup failures
  }
}

/**
 * Safely removes a disabled Skill or removed Rule:
 * - Untouched template -> delete automatically (and clean empty skill dir) so Pi stops discovering stale skills
 * - User-owned or manually edited file -> ask confirmation in UI mode; preserve + report pending in non-UI mode
 */
export async function removeTemplateFile(
  cwd: string,
  relPath: string,
  reason: string,
  ui: UIHandler,
): Promise<RemoveOutcome> {
  const absPath = join(cwd, relPath);
  if (!existsSync(absPath)) {
    return { status: "missing" };
  }

  const current = readFileSync(absPath, "utf8");
  const kind = inspectTemplateFile(current);

  if (kind === "untouched_template") {
    unlinkSync(absPath);
    cleanupEmptySkillDir(absPath);
    return { status: "removed" };
  }

  if (ui.hasUI) {
    const ok = await ui.confirm(
      `确认移除 ${relPath}？`,
      `${reason}。但该文件包含本地修改或为项目自建文件，是否删除？`,
    );
    if (ok) {
      unlinkSync(absPath);
      cleanupEmptySkillDir(absPath);
      return { status: "removed" };
    }
    return {
      status: "preserved",
      pendingMessage: `${reason}，用户选择保留包含本地修改的 ${relPath}。`,
    };
  }

  return {
    status: "preserved",
    pendingMessage: `${reason}，但 ${relPath} 含本地修改或为自建文件，未自动删除（请按需手动清理）。`,
  };
}

/**
 * Writes an exact file (such as .agents-env.yaml or AGENTS.md) only when content actually changed.
 */
export function writeIfChanged(
  cwd: string,
  relPath: string,
  nextContent: string,
): "created" | "updated" | "preserved" {
  const absPath = join(cwd, relPath);
  if (!existsSync(absPath)) {
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, nextContent, "utf8");
    return "created";
  }
  const current = readFileSync(absPath, "utf8");
  if (current === nextContent) {
    return "preserved";
  }
  writeFileSync(absPath, nextContent, "utf8");
  return "updated";
}
