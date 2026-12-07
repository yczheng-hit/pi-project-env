import type { ModelCompleter } from "../src/planner.js";
import { formatExecutionReport, runProjectEnv } from "../src/runner.js";
import type { UIHandler } from "../src/types.js";

const EMPTY_PROMPT_QUESTION = "你希望为这个项目创建或更新什么样的 AI 开发环境？";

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

interface PiUIContext {
  input(title: string, placeholder?: string): Promise<string | undefined>;
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

interface PiExtensionCommandContext {
  cwd: string;
  mode?: string;
  hasUI: boolean;
  ui: PiUIContext;
  model: unknown | undefined;
  modelRegistry: PiModelRegistry;
  signal?: AbortSignal;
  waitForIdle(): Promise<void>;
  reload(): Promise<void>;
}

interface PiExtensionAPI {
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

function createPiModelCompleter(ctx: PiExtensionCommandContext): ModelCompleter {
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

function createUIHandler(ctx: PiExtensionCommandContext): UIHandler {
  return {
    hasUI: ctx.hasUI,
    input: (prompt, placeholder) => ctx.ui.input(prompt, placeholder),
    select: (title, options) => ctx.ui.select(title, options),
    confirm: (title, message) => ctx.ui.confirm(title, message),
    notify: (message, level) => ctx.ui.notify(message, level),
  };
}

export default function projectEnvExtension(pi: PiExtensionAPI): void {
  pi.registerCommand("project-env", {
    description:
      "根据自然语言目标初始化或增量更新当前项目的 AI 开发环境（AGENTS.md、.agents-env.yaml、Skills、Rules 与记忆库）",
    handler: async (args, ctx) => {
      await ctx.waitForIdle();

      let userGoal = args.trim();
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
        const report = await runProjectEnv({
          cwd: ctx.cwd,
          userGoal,
          completer: createPiModelCompleter(ctx),
          ui: createUIHandler(ctx),
        });

        const formatted = formatExecutionReport(report);
        pi.sendMessage(
          {
            customType: "project-env-report",
            content: formatted,
            display: true,
            details: {
              mode: report.mode,
              created: report.created,
              updated: report.updated,
              preserved: report.preserved,
              pending: report.pending,
              hasFileChanges: report.hasFileChanges,
            },
          },
          { triggerTurn: false },
        );

        if (ctx.hasUI) {
          const summary = report.hasFileChanges
            ? `/project-env 完成：创建 ${report.created.length}，更新 ${report.updated.length}，保留 ${report.preserved.length}`
            : `/project-env 完成：零变更（保留 ${report.preserved.length} 项）`;
          ctx.ui.notify(summary, report.pending.length > 0 ? "warning" : "info");
        }

        // Reload Pi resources (AGENTS.md, .pi/skills/) in interactive/RPC sessions
        // when files actually changed. Non-interactive print/json runs exit right away.
        if (report.hasFileChanges && ctx.hasUI) {
          await ctx.reload();
          return;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        pi.sendMessage(
          {
            customType: "project-env-error",
            content: `## /project-env 执行失败\n\n${message}`,
            display: true,
          },
          { triggerTurn: false },
        );
        if (ctx.hasUI) {
          ctx.ui.notify(`/project-env 失败：${message}`, "error");
        }
      }
    },
  });
}
