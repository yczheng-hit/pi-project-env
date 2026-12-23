import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createLineDiff } from "../src/files.js";
import {
  applySuggestionsOneByOne,
  detectProtectedBashCommand,
  evaluateTurnForSuggestions,
  extractLatestTurnDigest,
  formatSuggestionCardLines,
  isProtectedSkillOrRulePath,
  shouldInspectTurn,
  type SessionBranchEntryLike,
} from "../src/advisor.js";
import {
  PROJECT_ENV_LESSON_EVENT,
  formatLessonHandoffCardLines,
  ingestLessonCandidates,
} from "../src/lessons.js";
import { isAutoUpdateEnabled, setAutoUpdateEnabled } from "../src/config.js";
import type { ModelCompleter } from "../src/planner.js";
// Lazy-loaded inside /project-env command so startup does not import planner/runner eagerly.
import { buildRuntimePromptSection } from "../src/runtime.js";
import { scanRepository } from "../src/scanner.js";
import type { LessonHandoffPayload, SuggestionItem, UIHandler } from "../src/types.js";

const EMPTY_PROMPT_QUESTION = "你希望为这个项目创建或更新什么样的 AI 开发环境？";
const ENTRY_SUGGESTION = "project-env-suggestion";
const ENTRY_CARD = "project-env-card";
const ENTRY_QUEUE = "project-env-queue";
const WIDGET_KEY = "project-env-advisor";

const WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "replace",
  "replace_match",
  "insert",
  "move",
  "copy",
]);

interface PiTextBlock {
  type: string;
  text?: string;
}

interface PiAssistantMessage {
  content?: PiTextBlock[];
  stopReason?: string;
  errorMessage?: string;
}

interface PiModelRegistry {
  getAvailable(): unknown[];
  complete(
    model: unknown,
    context: {
      systemPrompt?: string;
      messages: Array<{ role: "user"; content: string; timestamp: number }>;
    },
    options?: { signal?: AbortSignal },
  ): Promise<PiAssistantMessage>;
}

interface PiCustomTuiLike {
  requestRender?(): void;
  terminal?: { rows?: number; columns?: number };
}

interface PiKeybindingsLike {
  matches?(data: string, id: string): boolean;
}

interface PiUIContext {
  input(title: string, placeholder?: string): Promise<string | undefined>;
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setWidget?(key: string, content: string[] | undefined): void;
  custom?<T>(
    factory: (
      tui: PiCustomTuiLike,
      theme: PiThemeLike,
      keybindings: PiKeybindingsLike,
      done: (value: T) => void,
    ) => PiEntryRenderComponent & { handleInput?(data: string): void },
  ): Promise<T>;
}

interface PiSessionEntry extends SessionBranchEntryLike {
  customType?: string;
  data?: unknown;
}

interface PiSessionManager {
  getEntries?(): PiSessionEntry[];
  getBranch?(): PiSessionEntry[];
}

interface PiExtensionContext {
  cwd: string;
  mode?: string;
  hasUI: boolean;
  ui: PiUIContext;
  model: unknown | undefined;
  modelRegistry: PiModelRegistry;
  sessionManager?: PiSessionManager;
  signal?: AbortSignal;
}

interface PiExtensionCommandContext extends PiExtensionContext {
  waitForIdle(): Promise<void>;
  reload(): Promise<void>;
}

interface PiBeforeAgentStartEvent {
  systemPromptOptions?: {
    sections?: Record<string, string>;
  };
}

interface PiAgentSettledEvent {
  aborted?: boolean;
}

interface PiToolCallEvent {
  toolName?: string;
  input?: Record<string, unknown>;
}

interface PiThemeLike {
  fg(color: string, text: string): string;
}

interface PiEntryRenderComponent {
  render(width: number): readonly string[];
  invalidate(): void;
}

interface PiExtensionAPI {
  on?(
    event: "before_agent_start",
    handler: (event: PiBeforeAgentStartEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): void;
  on?(
    event: "session_start",
    handler: (event: unknown, ctx: PiExtensionContext) => Promise<void> | void,
  ): void;
  on?(
    event: "agent_settled",
    handler: (event: PiAgentSettledEvent, ctx: PiExtensionContext) => Promise<void> | void,
  ): void;
  on?(
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      ctx: PiExtensionContext,
    ) => Promise<{ block?: boolean; reason?: string } | undefined> | { block?: boolean; reason?: string } | undefined,
  ): void;
  registerEntryRenderer?<T = unknown>(
    customType: string,
    renderer: (
      entry: { data?: T },
      options: { expanded: boolean },
      theme: PiThemeLike,
    ) => PiEntryRenderComponent | undefined,
  ): void;
  appendEntry?<T = unknown>(customType: string, data?: T): void;
  events?: {
    on(channel: string, handler: (data: unknown) => void): (() => void) | void;
  };
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: PiExtensionCommandContext) => Promise<void>;
    },
  ): void;
  sendMessage(
    message: {
      customType: string;
      content: string;
      display: boolean;
      details?: unknown;
    },
    options?: {
      triggerTurn?: boolean;
      deliverAs?: "steer" | "followUp" | "nextTurn";
    },
  ): void;
}

interface CardEntryData {
  title: string;
  lines: string[];
}

interface QueueEntryData {
  items: SuggestionItem[];
}

function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x7f ? 2 : 1;
}

function wrapPlainLine(line: string, maxWidth: number): string[] {
  const limit = Math.max(16, maxWidth);
  if (!line) return [""];
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const ch of line) {
    const w = charDisplayWidth(ch);
    if (curW + w > limit && cur.length > 0) {
      out.push(cur);
      cur = ch;
      curW = w;
    } else {
      cur += ch;
      curW += w;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function createCardComponent(
  title: string,
  bodyLines: string[],
  theme: PiThemeLike,
): PiEntryRenderComponent {
  return {
    render(width: number): readonly string[] {
      const innerWidth = Math.max(20, width - 2);
      const rendered: string[] = [];
      for (const wrapped of wrapPlainLine(title, innerWidth)) {
        rendered.push(` ${theme.fg("accent", wrapped)}`);
      }
      for (const line of bodyLines) {
        for (const wrapped of wrapPlainLine(line, innerWidth)) {
          rendered.push(` ${theme.fg("dim", wrapped)}`);
        }
      }
      return rendered;
    },
    invalidate() {},
  };
}

function createPiModelCompleter(ctx: PiExtensionContext): ModelCompleter {
  return {
    async complete(systemPrompt: string, userPrompt: string): Promise<string> {
      const model = ctx.model ?? ctx.modelRegistry.getAvailable()[0];
      if (!model) {
        throw new Error("当前 Pi 会话没有可用的模型，请先通过 /model 或配置文件选择可用模型。");
      }

      const response = await ctx.modelRegistry.complete(
        model,
        {
          systemPrompt,
          messages: [
            {
              role: "user",
              content: userPrompt,
              timestamp: Date.now(),
            },
          ],
        },
        ctx.signal ? { signal: ctx.signal } : undefined,
      );

      if (response.stopReason === "error" && response.errorMessage) {
        throw new Error(`模型调用失败：${response.errorMessage}`);
      }

      const text = (response.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n")
        .trim();

      if (!text) {
        throw new Error("模型返回了空内容，无法生成环境变更方案。");
      }
      return text;
    },
  };
}

function stylePreviewLine(line: string, theme: PiThemeLike): string {
  if (line.startsWith("+++") || line.startsWith("---")) {
    return theme.fg("accent", line);
  }
  if (line.startsWith("+")) {
    return theme.fg("success", line);
  }
  if (line.startsWith("-")) {
    return theme.fg("error", line);
  }
  if (line.startsWith("原因：") || line.startsWith("更新方案：") || line.startsWith("验证方案：") || line.startsWith("当前审批：") || line.startsWith("全部待审批项") || line.startsWith("本次计划变更")) {
    return theme.fg("accent", line);
  }
  return line;
}

/**
 * Interactive scrollable full-content approval dialog for Pi TUI.
 * Guarantees the user can read every single line of a Rule/Skill or diff before approving,
 * without truncation or viewport overflow. Falls back to `ctx.ui.confirm` outside TUI.
 */
async function showScrollableApproval(
  ctx: PiExtensionContext,
  title: string,
  fullMessage: string,
): Promise<boolean> {
  if (!ctx.hasUI) return false;
  if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
    return ctx.ui.confirm(title, fullMessage);
  }

  const rawLines = fullMessage.split("\n");
  const result = await ctx.ui.custom<boolean>((tui, theme, keybindings, done) => {
    let scrollOffset = 0;
    let lastWrappedCount = rawLines.length;
    let lastVisibleCount = 16;

    return {
      render(width: number): readonly string[] {
        const innerWidth = Math.max(24, width - 2);
        const termRows = tui?.terminal?.rows ?? 28;
        const maxVisible = Math.max(8, Math.min(20, termRows - 8));
        lastVisibleCount = maxVisible;

        const wrappedLines: string[] = [];
        for (const rawLine of rawLines) {
          for (const segment of wrapPlainLine(rawLine, innerWidth)) {
            wrappedLines.push(segment);
          }
        }
        lastWrappedCount = wrappedLines.length;
        const maxOffset = Math.max(0, wrappedLines.length - maxVisible);
        if (scrollOffset > maxOffset) scrollOffset = maxOffset;

        const visible = wrappedLines.slice(scrollOffset, scrollOffset + maxVisible);
        const border = theme.fg("dim", "─".repeat(Math.max(20, width - 2)));
        const startNum = wrappedLines.length === 0 ? 0 : scrollOffset + 1;
        const endNum = Math.min(wrappedLines.length, scrollOffset + visible.length);
        const scrollStatus =
          wrappedLines.length > maxVisible
            ? `行 ${startNum}-${endNum} / 共 ${wrappedLines.length} 行（可滚动查看全部）`
            : `共 ${wrappedLines.length} 行（已显示全部）`;

        const out: string[] = [];
        out.push(` ${border}`);
        for (const t of wrapPlainLine(title, innerWidth)) {
          out.push(` ${theme.fg("accent", t)}`);
        }
        out.push(` ${theme.fg("dim", scrollStatus)}`);
        out.push(` ${border}`);
        for (const line of visible) {
          out.push(` ${stylePreviewLine(line, theme)}`);
        }
        out.push(` ${border}`);
        for (const hint of wrapPlainLine(
          "[y / Enter] 批准   [n / Esc] 跳过   [↑↓ / j k / PgUp PgDn / g G] 滚动查看全部",
          innerWidth,
        )) {
          out.push(` ${theme.fg("accent", hint)}`);
        }
        out.push(` ${border}`);
        return out;
      },
      handleInput(data: string): void {
        const maxOffset = Math.max(0, lastWrappedCount - lastVisibleCount);
        const pageStep = Math.max(4, lastVisibleCount - 2);

        if (data === "y" || data === "Y" || keybindings?.matches?.(data, "tui.select.confirm") || data === "\r" || data === "\n") {
          done(true);
          return;
        }
        if (data === "n" || data === "N" || keybindings?.matches?.(data, "tui.select.cancel") || data === "\x1b") {
          done(false);
          return;
        }
        if (data === "\x1b[A" || data === "k") {
          scrollOffset = Math.max(0, scrollOffset - 1);
          tui?.requestRender?.();
          return;
        }
        if (data === "\x1b[B" || data === "j") {
          scrollOffset = Math.min(maxOffset, scrollOffset + 1);
          tui?.requestRender?.();
          return;
        }
        if (data === "\x1b[5~" || data === "b") {
          scrollOffset = Math.max(0, scrollOffset - pageStep);
          tui?.requestRender?.();
          return;
        }
        if (data === "\x1b[6~" || data === " ") {
          scrollOffset = Math.min(maxOffset, scrollOffset + pageStep);
          tui?.requestRender?.();
          return;
        }
        if (data === "g") {
          scrollOffset = 0;
          tui?.requestRender?.();
          return;
        }
        if (data === "G") {
          scrollOffset = maxOffset;
          tui?.requestRender?.();
        }
      },
      invalidate() {},
    };
  });

  return result === true;
}

function createUIHandler(
  ctx: PiExtensionContext,
  showPreview?: (title: string, lines: string[]) => void,
): UIHandler {
  return {
    hasUI: ctx.hasUI,
    input: (prompt, placeholder) => ctx.ui.input(prompt, placeholder),
    select: (title, options) => ctx.ui.select(title, options),
    confirm: (title, message) => showScrollableApproval(ctx, title, message),
    notify: (message, level) => ctx.ui.notify(message, level),
    showPreview,
  };
}

export default function projectEnvExtension(pi: PiExtensionAPI): void {
  let pendingSuggestions: SuggestionItem[] = [];
  let lastEvaluatedTurnKey: string | undefined;
  let lastCtx: PiExtensionContext | undefined;

  const syncWidget = (ctx: PiExtensionContext) => {
    if (!ctx.hasUI || !ctx.ui.setWidget) return;
    if (pendingSuggestions.length === 0) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    const labels = pendingSuggestions.map((s) => s.targetPath).join(", ");
    ctx.ui.setWidget(WIDGET_KEY, [
      `[project-env] ${pendingSuggestions.length} 条待确认建议 (${labels}) — /project-env apply 逐个确认 · /project-env dismiss 忽略`,
    ]);
  };

  const persistQueue = (items: SuggestionItem[]) => {
    pendingSuggestions = items;
    pi.appendEntry?.<QueueEntryData>(ENTRY_QUEUE, { items });
  };

  // Show user-facing output WITHOUT polluting main LLM context in interactive mode (CustomEntry).
  // In non-interactive print/json mode, fall back to sendMessage so automated runs can read the report.
  const displayOutput = (
    ctx: PiExtensionContext,
    title: string,
    markdownContent: string,
    customType: string,
    details?: unknown,
  ) => {
    if (ctx.hasUI && pi.appendEntry && pi.registerEntryRenderer) {
      pi.appendEntry<CardEntryData>(ENTRY_CARD, {
        title,
        lines: markdownContent.split("\n"),
      });
      return;
    }
    pi.sendMessage(
      {
        customType,
        content: markdownContent,
        display: true,
        ...(details !== undefined ? { details } : {}),
      },
      { triggerTurn: false },
    );
  };

  // Register CustomEntry renderers (never participate in LLM context -> 0 extra tokens in main chat!)
  pi.registerEntryRenderer?.<CardEntryData>(ENTRY_SUGGESTION, (entry, _opts, theme) => {
    const data = entry.data;
    if (!data) return undefined;
    return createCardComponent(data.title, data.lines, theme);
  });

  pi.registerEntryRenderer?.<CardEntryData>(ENTRY_CARD, (entry, _opts, theme) => {
    const data = entry.data;
    if (!data) return undefined;
    return createCardComponent(data.title, data.lines, theme);
  });

  // Restore pending suggestions across /reload or session resume
  pi.on?.("session_start", (_event, ctx) => {
    pendingSuggestions = [];
    const entries = ctx.sessionManager?.getEntries?.() ?? [];
    lastCtx = ctx;
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === ENTRY_QUEUE && entry.data) {
        const data = entry.data as Partial<QueueEntryData>;
        if (Array.isArray(data.items)) {
          pendingSuggestions = data.items;
        }
      }
    }
    syncWidget(ctx);
  });

  // Explicit lesson-candidate handoff from BTW (/btw:lesson -> project-env preview/save queue).
  // Reuses the exact existing pendingSuggestions queue, card renderer, widget, and `/project-env apply`.
  pi.events?.on(PROJECT_ENV_LESSON_EVENT, (raw) => {
    if (!raw || typeof raw !== "object") return;
    const payload = raw as Partial<LessonHandoffPayload>;
    if (!Array.isArray(payload.candidates) || payload.candidates.length === 0) return;

    const targetCwd =
      typeof payload.cwd === "string" && payload.cwd.trim()
        ? payload.cwd.trim()
        : lastCtx?.cwd;
    if (!targetCwd) return;

    const snapshot = scanRepository(targetCwd);
    const result = ingestLessonCandidates(
      targetCwd,
      {
        cwd: targetCwd,
        source: "btw",
        presetRole: payload.presetRole ?? null,
        createdAt: payload.createdAt,
        candidates: payload.candidates,
      },
      snapshot,
    );

    if (result.suggestions.length > 0) {
      const byId = new Map(pendingSuggestions.map((s) => [s.id, s]));
      for (const item of result.suggestions) {
        byId.set(item.id, item);
      }
      persistQueue([...byId.values()]);
    }

    const baseLines =
      result.suggestions.length > 0 ? formatSuggestionCardLines(result.suggestions) : [];
    const cardLines = formatLessonHandoffCardLines(result, baseLines);
    const title = `[project-env] 来自 BTW${payload.presetRole ? ` (/${payload.presetRole})` : ""} 的教训候选（不占主线上下文）`;

    if (pi.appendEntry && pi.registerEntryRenderer) {
      pi.appendEntry<CardEntryData>(ENTRY_SUGGESTION, { title, lines: cardLines });
    } else if (lastCtx?.hasUI) {
      lastCtx.ui.notify(cardLines.join("\n"), "info");
    }
    if (lastCtx) {
      syncWidget(lastCtx);
    }
  });

  // Runtime bridge: surface active memory bindings and .pi/rules/ (including parent project rules)
  pi.on?.("before_agent_start", (event, ctx) => {
    lastCtx = ctx;
    const section = buildRuntimePromptSection(ctx.cwd);
    if (!section || !event.systemPromptOptions) return;
    if (!event.systemPromptOptions.sections) {
      event.systemPromptOptions.sections = {};
    }
    event.systemPromptOptions.sections["project_env"] = section;
  });

  // Application-layer approval gate for tool calls targeting .pi/skills/** or .pi/rules/**.
  // Covers direct file write tools (when path is provided) and non-read-only bash commands
  // that explicitly reference .pi/skills or .pi/rules. This is NOT an OS-level sandbox.
  pi.on?.("tool_call", async (event, ctx) => {
    const toolName = event.toolName ?? "";
    if (!isAutoUpdateEnabled(ctx.cwd).initialized) return undefined;

    if (toolName === "bash") {
      const command = typeof event.input?.command === "string" ? event.input.command : undefined;
      const detected = detectProtectedBashCommand(ctx.cwd, command);
      if (!detected || !command) return undefined;

      const targetSummary = detected.targets.join(" / ");
      if (!ctx.hasUI) {
        return {
          block: true,
          reason: `非交互模式下禁止通过 bash 修改受保护目录（${targetSummary}）。请先输出修改建议与验证方案，由人工确认后再执行。`,
        };
      }

      const fullPreviewLines = [
        `AI 试图通过 bash 执行可能修改 ${targetSummary} 的命令`,
        "--- 完整 bash 命令 ---",
        ...command.split("\n"),
      ];
      if (pi.appendEntry && pi.registerEntryRenderer) {
        pi.appendEntry<CardEntryData>(ENTRY_CARD, {
          title: `[project-env] bash 修改审批：${targetSummary}`,
          lines: fullPreviewLines,
        });
      }
      const ok = await showScrollableApproval(
        ctx,
        `人工拍板：允许执行涉及 ${targetSummary} 的 bash 命令？`,
        fullPreviewLines.join("\n"),
      );
      if (!ok) {
        return {
          block: true,
          reason: `用户拒绝通过 bash 修改 ${targetSummary}。请先给出具体的修改建议、改动差异和验证方案，待用户确认拍板后再修改。`,
        };
      }
      return undefined;
    }

    if (!WRITE_TOOL_NAMES.has(toolName)) return undefined;

    const rawPath =
      typeof event.input?.path === "string" ? event.input.path : undefined;
    const protectedRel = isProtectedSkillOrRulePath(ctx.cwd, rawPath);
    if (!protectedRel) return undefined;
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `禁止未经人工确认直接修改 ${protectedRel}。请先输出修改建议与验证方案，由人工确认后再执行。`,
      };
    }

    const absTarget = join(ctx.cwd, protectedRel);
    let detailBody: string;
    if (typeof event.input?.content === "string") {
      if (existsSync(absTarget)) {
        const current = readFileSync(absTarget, "utf8");
        detailBody = `--- 完整变更差异 (diff) ---\n${createLineDiff(protectedRel, current, event.input.content)}`;
      } else {
        detailBody = `--- 拟创建完整内容 ---\n${event.input.content}`;
      }
    } else if (typeof event.input?.text === "string") {
      detailBody = `--- 拟写入完整片段 (${toolName}) ---\n${event.input.text}`;
    } else if (typeof event.input?.match === "string" || typeof event.input?.replacement === "string") {
      detailBody = `--- 局部替换 (${toolName}) ---\n- ${String(event.input?.match ?? "")}\n+ ${String(event.input?.replacement ?? "")}`;
    } else {
      detailBody = JSON.stringify(event.input ?? {}, null, 2);
    }

    const fullPreviewLines = [
      `AI 试图通过 ${toolName} 直接修改 ${protectedRel}`,
      ...detailBody.split("\n"),
    ];
    if (pi.appendEntry && pi.registerEntryRenderer) {
      pi.appendEntry<CardEntryData>(ENTRY_CARD, {
        title: `[project-env] 直接修改审批：${protectedRel}`,
        lines: fullPreviewLines,
      });
    }
    const ok = await showScrollableApproval(
      ctx,
      `人工拍板：允许通过 ${toolName} 修改 ${protectedRel}？`,
      fullPreviewLines.join("\n"),
    );
    if (!ok) {
      return {
        block: true,
        reason: `用户拒绝直接修改 ${protectedRel}。请先给出具体的修改建议、改动差异和验证方案，待用户确认拍板后再修改。`,
      };
    }
    return undefined;
  });

  // Post-reply side-channel advisor (0 main LLM context tokens!)
  let advisorAbort: AbortController | undefined;

  pi.on?.("agent_settled", (event, ctx) => {
    if (event?.aborted || !ctx.hasUI) return;
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const digest = extractLatestTurnDigest(branch);
    if (!digest || digest.turnKey === lastEvaluatedTurnKey) return;
    if (!shouldInspectTurn(ctx.cwd, digest)) return;

    lastEvaluatedTurnKey = digest.turnKey;

    // Run advisor off the foreground settlement path with a bounded timeout so the user can type immediately.
    advisorAbort?.abort();
    const controller = new AbortController();
    advisorAbort = controller;
    const timeout = setTimeout(() => controller.abort(), 25_000);
    timeout.unref?.();

    const cwd = ctx.cwd;
    const completer = createPiModelCompleter({ ...ctx, signal: controller.signal });
    void (async () => {
      try {
        const snapshot = scanRepository(cwd);
        if (controller.signal.aborted) return;
        const items = await evaluateTurnForSuggestions(digest, snapshot, completer);
        if (controller.signal.aborted || items.length === 0) return;

        // Merge into pending queue (dedupe by item id)
        const byId = new Map(pendingSuggestions.map((s) => [s.id, s]));
        for (const item of items) {
          byId.set(item.id, item);
        }
        persistQueue([...byId.values()]);

        const cardLines = formatSuggestionCardLines(items);
        if (pi.appendEntry && pi.registerEntryRenderer) {
          pi.appendEntry<CardEntryData>(ENTRY_SUGGESTION, {
            title: "[project-env] Skill / Rule 更新建议（旁路提示，不占主线上下文）",
            lines: cardLines,
          });
        } else if (ctx.hasUI) {
          ctx.ui.notify(cardLines.join("\n"), "info");
        }
        syncWidget(ctx);
      } catch {
        // Side-channel advisor errors must never disturb the main session.
      } finally {
        clearTimeout(timeout);
        if (advisorAbort === controller) advisorAbort = undefined;
      }
    })();
  });

  pi.registerCommand("project-env", {
    description:
      "初始化/更新项目 AI 开发环境，或管理旁路 Skill/Rule 自动建议（auto on|off、status、apply、dismiss）",
    handler: async (args, ctx) => {
      await ctx.waitForIdle();

      const trimmed = args.trim();
      const lower = trimmed.toLowerCase();

      // Subcommand: /project-env auto on | off
      if (lower === "auto off" || lower === "auto on") {
        const enable = lower === "auto on";
        const ok = setAutoUpdateEnabled(ctx.cwd, enable);
        if (!ok) {
          const msg = "当前项目尚未通过 /project-env 初始化（缺少 .agents-env.yaml），自动建议默认未开启。";
          displayOutput(ctx, "[project-env]", msg, "project-env-status");
          if (ctx.hasUI) ctx.ui.notify(msg, "warning");
          return;
        }
        const msg = enable
          ? "已开启当前项目的自动 Skill/Rule 更新建议（写入 .agents-env.yaml: auto_update: true）。"
          : "已关闭当前项目的自动 Skill/Rule 更新建议（写入 .agents-env.yaml: auto_update: false）。";
        displayOutput(ctx, "[project-env]", msg, "project-env-status");
        if (ctx.hasUI) ctx.ui.notify(msg, "info");
        return;
      }

      // Subcommand: /project-env status
      if (lower === "status") {
        const gate = isAutoUpdateEnabled(ctx.cwd);
        const lines = [
          `- 项目初始化状态：${gate.initialized ? "已初始化（存在 .agents-env.yaml）" : "未初始化（自动建议未开启）"}`,
          `- 自动 Skill/Rule 建议：${gate.enabled ? "已开启（可用 /project-env auto off 关闭）" : "已关闭（可用 /project-env auto on 开启）"}`,
          `- 待确认建议队列：${pendingSuggestions.length} 条`,
          ...pendingSuggestions.map(
            (s, idx) => `  ${idx + 1}. [${s.action === "create" ? "新增" : "更新"}] ${s.targetPath} — ${s.reason}`,
          ),
        ];
        displayOutput(ctx, "[project-env] 状态", lines.join("\n"), "project-env-status");
        return;
      }

      // Subcommand: /project-env dismiss
      if (lower === "dismiss") {
        const count = pendingSuggestions.length;
        persistQueue([]);
        syncWidget(ctx);
        const msg = count > 0 ? `已忽略并清空 ${count} 条待确认建议。` : "当前没有待确认建议。";
        displayOutput(ctx, "[project-env]", msg, "project-env-status");
        if (ctx.hasUI) ctx.ui.notify(msg, "info");
        return;
      }

      // Subcommand: /project-env apply (one-by-one human approval + verification)
      if (lower === "apply") {
        if (pendingSuggestions.length === 0) {
          const msg = "当前没有待确认的 Skill/Rule 更新建议。";
          displayOutput(ctx, "[project-env]", msg, "project-env-status");
          if (ctx.hasUI) ctx.ui.notify(msg, "info");
          return;
        }

        const itemsToReview = [...pendingSuggestions];
        const result = await applySuggestionsOneByOne(
          ctx.cwd,
          itemsToReview,
          createUIHandler(ctx, (title, lines) => {
            if (pi.appendEntry && pi.registerEntryRenderer) {
              pi.appendEntry<CardEntryData>(ENTRY_CARD, { title, lines });
            }
          }),
        );

        persistQueue([]);
        syncWidget(ctx);

        const reportLines: string[] = [
          `- 已批准写入 (${result.applied.length})：${result.applied.length > 0 ? result.applied.join(", ") : "无"}`,
          `- 已跳过 (${result.skipped.length})：${result.skipped.length > 0 ? result.skipped.join(", ") : "无"}`,
        ];
        for (const v of result.verifications) {
          reportLines.push(
            `- 验证 ${v.targetPath}：${v.ok ? "通过" : "存在问题"}（${v.checks.join("；")}）`,
          );
          for (const issue of v.issues) {
            reportLines.push(`  - ⚠ ${issue}`);
          }
          reportLines.push(`  - 后续场景验证：${v.manualCheck}`);
        }

        displayOutput(
          ctx,
          "[project-env] 建议审批与验证结果",
          reportLines.join("\n"),
          "project-env-apply",
          result,
        );

        if (result.hasFileChanges && ctx.hasUI) {
          await ctx.reload();
          return;
        }
        return;
      }

      // Standard /project-env <natural language goal>
      let userGoal = trimmed;
      if (!userGoal) {
        if (!ctx.hasUI) {
          pi.sendMessage(
            {
              customType: "project-env-prompt",
              content: EMPTY_PROMPT_QUESTION,
              display: true,
            },
            { triggerTurn: false },
          );
          return;
        }

        const answer = await ctx.ui.input(
          EMPTY_PROMPT_QUESTION,
          "例如：为这个 Python CLI 建立开发环境，优先使用仓库文档，暂时不用记忆库",
        );
        userGoal = (answer ?? "").trim();
        if (!userGoal) {
          ctx.ui.notify("已取消 /project-env。", "info");
          return;
        }
      }

      if (ctx.hasUI) {
        ctx.ui.notify("正在分析项目并规划 AI 开发环境变更...", "info");
      }

      try {
        const { formatExecutionReport, runProjectEnv } = await import("../src/runner.js");
        const report = await runProjectEnv({
          cwd: ctx.cwd,
          userGoal,
          completer: createPiModelCompleter(ctx),
          ui: createUIHandler(ctx, (title, lines) => {
            if (pi.appendEntry && pi.registerEntryRenderer) {
              pi.appendEntry<CardEntryData>(ENTRY_CARD, { title, lines });
            }
          }),
          // Interactive runs enforce per-item approval before adding/updating Skills or Rules.
          confirmArtifacts: ctx.hasUI,
        });

        const formatted = formatExecutionReport(report);
        displayOutput(
          ctx,
          `[project-env] 执行完成（${report.mode === "init" ? "初始化" : "增量更新"}）`,
          formatted,
          "project-env-report",
          {
            mode: report.mode,
            created: report.created,
            updated: report.updated,
            removed: report.removed,
            preserved: report.preserved,
            pending: report.pending,
            hasFileChanges: report.hasFileChanges,
          },
        );

        if (ctx.hasUI) {
          const summary = report.hasFileChanges
            ? `/project-env 完成：创建 ${report.created.length}，更新 ${report.updated.length}，移除 ${report.removed.length}，保留 ${report.preserved.length}`
            : `/project-env 完成：零变更（保留 ${report.preserved.length} 项）`;
          ctx.ui.notify(summary, report.pending.length > 0 ? "warning" : "info");
        }

        if (report.hasFileChanges && ctx.hasUI) {
          await ctx.reload();
          return;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        displayOutput(
          ctx,
          "[project-env] 执行失败",
          `## /project-env 执行失败\n\n${message}`,
          "project-env-error",
        );
        if (ctx.hasUI) {
          ctx.ui.notify(`/project-env 失败：${message}`, "error");
        }
      }
    },
  });
}
