import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TEMPLATE_MARKER_PREFIX } from "./scanner.js";
import { AGENTS_BEGIN_MARKER, AGENTS_END_MARKER } from "./templates.js";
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

  // Standard LCS DP for small markdown files (typical templates are < 200 lines).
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
  status: "created" | "updated" | "preserved";
  conflict?: ConflictDetail;
  pendingMessage?: string;
}

/**
 * Writes a template-managed Skill or Rule file with lightweight safety:
 * - Missing file -> create
 * - Byte-identical content -> zero-change preserve
 * - Existing file without template marker (user-owned) -> skip & preserve
 * - Existing template file with different content -> show diff, keep current file by default, ask user if UI available
 */
export async function applyTemplateFile(
  cwd: string,
  relPath: string,
  nextContent: string,
  ui: UIHandler,
): Promise<WriteOutcome> {
  const absPath = join(cwd, relPath);
  if (!existsSync(absPath)) {
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, nextContent, "utf8");
    return { status: "created" };
  }

  const current = readFileSync(absPath, "utf8");
  if (current === nextContent) {
    return { status: "preserved" };
  }

  // User-owned file without explicit template marker: skip and preserve.
  if (!current.includes(TEMPLATE_MARKER_PREFIX)) {
    return { status: "preserved" };
  }

  // Template file differs from incoming content -> conflict handling.
  const diff = createLineDiff(relPath, current, nextContent);
  if (ui.hasUI) {
    ui.notify(`检测到文件修改冲突：${relPath}\n${diff}`, "warning");
    const optKeep = `保留当前文件 (${relPath})`;
    const optOverwrite = `覆盖为最新模板 (${relPath})`;
    const choice = await ui.select(`文件 ${relPath} 与新模板存在差异，请选择：`, [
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
