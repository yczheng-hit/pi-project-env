import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import projectEnvExtension from "../extensions/project-env.js";
import {
  extractLatestTurnDigest,
  isProtectedSkillOrRulePath,
  shouldInspectTurn,
} from "../src/advisor.js";
import { isAutoUpdateEnabled, serializeConfigYaml } from "../src/config.js";
import { FakeMemoryAdapter } from "../src/memory/fake-adapter.js";
import { runProjectEnv } from "../src/runner.js";
import type { UIHandler } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempRepo(prefix = "project-env-advisor-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRepoConfig(cwd: string, autoUpdate?: boolean): void {
  writeFileSync(
    join(cwd, ".agents-env.yaml"),
    serializeConfigYaml({
      schema_version: 1,
      project: { id: "demo-123456", name: "demo" },
      memory: { mode: "disabled", status: "disabled" },
      ...(autoUpdate !== undefined ? { auto_update: autoUpdate } : {}),
    }),
    "utf8",
  );
  writeFileSync(
    join(cwd, "AGENTS.md"),
    "# AGENTS.md\n\n<!-- project-env:begin -->\n\n## 项目目标\n\n测试项目\n\n<!-- project-env:end -->\n",
    "utf8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Skill/Rule side-channel advisor & human approval gates", () => {
  it("never activates auto-suggestions in repos without .agents-env.yaml, and respects /project-env auto off|on", async () => {
    const uninitDir = makeTempRepo();
    const digest = extractLatestTurnDigest([
      { id: "u1", type: "message", message: { role: "user", content: "以后记住禁止使用 any" } },
      {
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "好的，已修改。" }] },
      },
    ]);
    expect(digest).toBeDefined();
    // Uninitialized repo -> auto-suggest MUST stay off
    expect(isAutoUpdateEnabled(uninitDir)).toEqual({ initialized: false, enabled: false });
    expect(shouldInspectTurn(uninitDir, digest)).toBe(false);

    // Initialized repo -> enabled by default
    initRepoConfig(uninitDir);
    expect(isAutoUpdateEnabled(uninitDir)).toEqual({ initialized: true, enabled: true });
    expect(shouldInspectTurn(uninitDir, digest)).toBe(true);

    // Trivial chitchat without engineering tools or preference signals -> skipped with 0 tokens
    const chitchat = extractLatestTurnDigest([
      { id: "u2", type: "message", message: { role: "user", content: "今天天气不错" } },
      {
        id: "a2",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "是的！" }] },
      },
    ]);
    expect(shouldInspectTurn(uninitDir, chitchat)).toBe(false);
  });

  it("runs side-channel advisor on agent_settled with 0 sendMessage calls (zero main LLM context pollution) and supports one-by-one /project-env apply + auto verification", async () => {
    const cwd = makeTempRepo();
    initRepoConfig(cwd);

    const handlers: Record<string, (...args: any[]) => any> = {};
    let commandHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
    const appendedEntries: Array<{ customType: string; data: unknown }> = [];
    const sentMessages: Array<{ customType: string; content: string }> = [];
    const entryRenderers = new Map<string, (...args: any[]) => any>();

    projectEnvExtension({
      on(event: any, handler: any) {
        handlers[event] = handler;
      },
      registerEntryRenderer(customType, renderer) {
        entryRenderers.set(customType, renderer);
      },
      appendEntry(customType, data) {
        appendedEntries.push({ customType, data });
      },
      registerCommand(name, opts) {
        if (name === "project-env") commandHandler = opts.handler;
      },
      sendMessage(msg) {
        sentMessages.push({ customType: msg.customType, content: msg.content });
      },
    });

    const widgetUpdates: Array<{ key: string; content: string[] | undefined }> = [];
    const reloadSpy = vi.fn(async () => {});
    const completeSpy = vi.fn(async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            should_propose: true,
            suggestions: [
              {
                kind: "rule",
                action: "create",
                reason: "本次踩坑暴露了导出接口破坏性变更风险",
                update_plan: "新增 .pi/rules/public-api-compat.md 并同步到 AGENTS.md",
                verification_plan: "下次修改导出符号时核对是否先读取此规则",
                rule_spec: {
                  id: "public-api-compat",
                  title: "公共 API 兼容性约束",
                  trigger: "修改对外导出函数或接口类型",
                  summary: "禁止破坏向后兼容性",
                  guidelines: ["新增参数必须可选", "禁止删除既有导出字段"],
                },
              },
              {
                kind: "skill",
                action: "create",
                reason: "本轮跑通了多步发版检查流程",
                update_plan: "新增 .pi/skills/release-check/SKILL.md",
                verification_plan: "重载后试跑 /skill:release-check",
                skill_spec: {
                  name: "release-check",
                  description: "发布前的构建、测试与 changelog 检查流程",
                  when_to_use: "准备发布新版本前",
                  steps: ["运行 npm run typecheck", "运行 npm test"],
                },
              },
            ],
          }),
        },
      ],
    }));

    const branch = [
      { id: "u1", type: "message", message: { role: "user", content: "修复导出类型并记住以后别破坏公共 API" } },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", name: "replace", arguments: { path: "src/index.ts" } },
            { type: "text", text: "已修复导出兼容性。" },
          ],
        },
      },
    ];

    const baseCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      ui: {
        input: vi.fn(),
        select: vi.fn(async () => undefined),
        // Approve item 1 (Rule), skip item 2 (Skill) -> tests per-item confirmation with full content!
        confirm: vi.fn(async (title: string, message: string) => {
          if (title.includes("public-api-compat")) {
            expect(message).toContain("全部待审批项 (2)");
            expect(message).toContain("release-check");
            expect(message).toContain("--- 拟创建完整内容 ---");
            expect(message).toContain("# 公共 API 兼容性约束");
            expect(message).toContain("触发条件：修改对外导出函数或接口类型");
            expect(message).toContain("新增参数必须可选");
            return true;
          }
          expect(message).toContain("--- 拟创建完整内容 ---");
          expect(message).toContain("release-check");
          return false; // skip release-check
        }),
        notify: vi.fn(),
        setWidget: (key: string, content: string[] | undefined) => {
          widgetUpdates.push({ key, content });
        },
      },
      model: { id: "test-model" },
      modelRegistry: { getAvailable: () => [{ id: "test-model" }], complete: completeSpy },
      sessionManager: {
        getBranch: () => branch,
        getEntries: () =>
          appendedEntries.map((e) => ({ type: "custom", customType: e.customType, data: e.data })),
      },
      waitForIdle: async () => {},
      reload: reloadSpy,
    };

    // 1. agent_settled triggers side-channel advisor
    await handlers["agent_settled"]({ aborted: false }, baseCtx);
    // Advisor runs non-blocking off the foreground settlement path; yield microtasks/ticks so the mock resolves.
    await new Promise((r) => setTimeout(r, 20));
    expect(completeSpy).toHaveBeenCalledTimes(1);
    // CRITICAL: zero sendMessage calls in interactive mode -> 0 main LLM context pollution!
    expect(sentMessages).toEqual([]);
    // Suggestion rendered via CustomEntry + widget shown
    const suggestionEntry = appendedEntries.find((e) => e.customType === "project-env-suggestion");
    expect(suggestionEntry).toBeDefined();
    expect(widgetUpdates[widgetUpdates.length - 1]?.content?.[0]).toContain("2 条待确认建议");

    // Verify CustomEntry renderer works cleanly within terminal width
    const renderer = entryRenderers.get("project-env-suggestion");
    expect(renderer).toBeDefined();
    const comp = renderer!(
      { data: suggestionEntry!.data },
      { expanded: false },
      { fg: (_c: string, t: string) => t },
    );
    const renderedLines = comp.render(60);
    expect(renderedLines.join("\n")).toContain("/project-env apply");
    expect(renderedLines.join("\n")).toContain("公共 API 兼容性约束");
    expect(renderedLines.join("\n")).toContain("新增参数必须可选");

    // 2. /project-env apply walks through items one-by-one (approves rule, skips skill)
    await commandHandler!("apply", baseCtx);
    expect(baseCtx.ui.confirm).toHaveBeenCalledTimes(2);
    expect(existsSync(join(cwd, ".pi/rules/public-api-compat.md"))).toBe(true);
    expect(existsSync(join(cwd, ".pi/skills/release-check/SKILL.md"))).toBe(false);
    // AGENTS.md rule index synced & reload triggered
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain(".pi/rules/public-api-compat.md");
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    // Widget cleared after applying
    expect(widgetUpdates[widgetUpdates.length - 1]?.content).toBeUndefined();
    // Apply card also stayed off LLM context
    expect(sentMessages).toEqual([]);

    // 3. /project-env auto off persists auto_update: false and prevents future advisor calls
    await commandHandler!("auto off", baseCtx);
    expect(isAutoUpdateEnabled(cwd)).toEqual({ initialized: true, enabled: false });
    await handlers["agent_settled"]({ aborted: false }, {
      ...baseCtx,
      sessionManager: {
        getBranch: () => [
          { id: "u2", type: "message", message: { role: "user", content: "以后不要用 eval" } },
          { id: "a2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的" }] } },
        ],
      },
    });
    // Model NOT called again because auto_update is off!
    expect(completeSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces tool_call hard gate on direct writes to .pi/skills/ and .pi/rules/ in initialized repos", async () => {
    const cwd = makeTempRepo();
    initRepoConfig(cwd);

    let toolCallHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
    projectEnvExtension({
      on(event: any, handler: any) {
        if (event === "tool_call") toolCallHandler = handler;
      },
      registerCommand() {},
      sendMessage() {},
    });
    expect(toolCallHandler).toBeDefined();

    expect(isProtectedSkillOrRulePath(cwd, ".pi/rules/api.md")).toBe(".pi/rules/api.md");
    expect(isProtectedSkillOrRulePath(cwd, join(cwd, ".pi/skills/foo/SKILL.md"))).toBe(
      ".pi/skills/foo/SKILL.md",
    );
    expect(isProtectedSkillOrRulePath(cwd, "src/index.ts")).toBeUndefined();

    // Ordinary source file -> allowed without prompt
    const confirmSpy = vi.fn(async () => false);
    const ctx = {
      cwd,
      hasUI: true,
      ui: { input: vi.fn(), select: vi.fn(), confirm: confirmSpy, notify: vi.fn() },
      model: undefined,
      modelRegistry: { getAvailable: () => [], complete: vi.fn() },
    };

    const normalRes = await toolCallHandler!(
      { toolName: "write", input: { path: "src/app.ts", content: "export const x = 1;" } },
      ctx,
    );
    expect(normalRes).toBeUndefined();
    expect(confirmSpy).not.toHaveBeenCalled();

    // Direct write to .pi/rules/ -> prompts human; rejected -> blocked!
    const blockedRes = await toolCallHandler!(
      { toolName: "write", input: { path: ".pi/rules/sneaky.md", content: "# Rule" } },
      ctx,
    );
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(blockedRes?.block).toBe(true);
    expect(blockedRes?.reason).toContain("验证方案");

    // Approved -> allowed
    confirmSpy.mockResolvedValueOnce(true);
    const allowedRes = await toolCallHandler!(
      { toolName: "write", input: { path: ".pi/skills/my-skill/SKILL.md", content: "---\n---" } },
      ctx,
    );
    expect(allowedRes).toBeUndefined();

    // Long content (> 600 chars) must NOT be truncated in tool_call approval & works with scrollable custom UI
    const longRuleContent = Array.from({ length: 30 }, (_, i) => `- 详细规则条目第 ${i + 1} 条：必须完整可见`).join("\n");
    let customRenderedTop = "";
    let customRenderedBottom = "";
    const tuiCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      ui: {
        input: vi.fn(),
        select: vi.fn(),
        confirm: vi.fn(async () => false),
        notify: vi.fn(),
        custom: async (factory: any) =>
          new Promise<boolean>((resolveDone) => {
            const comp = factory(
              { terminal: { rows: 18, columns: 80 }, requestRender: () => {} },
              { fg: (_c: string, t: string) => t },
              { matches: () => false },
              resolveDone,
            );
            customRenderedTop = comp.render(80).join("\n");
            // Jump to bottom with 'G' to inspect the very last line, then approve with 'y'
            comp.handleInput("G");
            customRenderedBottom = comp.render(80).join("\n");
            comp.handleInput("y");
          }),
      },
      model: undefined,
      modelRegistry: { getAvailable: () => [], complete: vi.fn() },
    };

    const longRes = await toolCallHandler!(
      { toolName: "write", input: { path: ".pi/rules/long-rule.md", content: longRuleContent } },
      tuiCtx,
    );
    expect(longRes).toBeUndefined();
    expect(customRenderedTop).toContain("详细规则条目第 1 条");
    expect(customRenderedTop).toContain("可滚动查看全部");
    expect(customRenderedBottom).toContain("详细规则条目第 30 条：必须完整可见");
  });

  it("enforces per-item human approval in /project-env <goal> when confirmArtifacts is true", async () => {
    const cwd = makeTempRepo();
    const adapter = new FakeMemoryAdapter();

    // User approves rule-a and skips rule-b; confirm dialog receives full content preview
    const previewSpy = vi.fn();
    const confirmSpy = vi.fn(async (title: string, message: string) => {
      if (title.includes("rule-a")) {
        expect(message).toContain("# 规则 A");
        expect(message).toContain("保持 A 幂等");
        return true;
      }
      expect(message).toContain("# 规则 B");
      return false; // skip rule-b
    });
    const ui: UIHandler = {
      hasUI: true,
      input: vi.fn(async () => undefined),
      select: vi.fn(async () => undefined),
      confirm: confirmSpy,
      notify: vi.fn(),
      showPreview: previewSpy,
    };
    const report = await runProjectEnv({
      cwd,
      userGoal: "新增 rule-a 和 rule-b 两条规则",
      adapter,
      ui,
      confirmArtifacts: true,
      completer: {
        async complete() {
          return JSON.stringify({
            operation_summary: "新增两条项目规则",
            project: { name: "gate-demo", goal_action: "set", goal: "门禁演示项目" },
            knowledge: { action: "set", sources: [] },
            memory: { intent: "disable" },
            skills: { enable: [], disable: [], custom: [] },
            rules: {
              add_or_update: [
                {
                  id: "rule-a",
                  title: "规则 A",
                  trigger: "修改 A 模块",
                  summary: "约束 A",
                  guidelines: ["保持 A 幂等"],
                },
                {
                  id: "rule-b",
                  title: "规则 B",
                  trigger: "修改 B 模块",
                  summary: "约束 B",
                  guidelines: ["保持 B 兼容"],
                },
              ],
              remove: [],
            },
            project_requirements: { action: "set", items: [] },
          });
        },
      },
    });

    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(previewSpy).toHaveBeenCalledTimes(2);
    expect(existsSync(join(cwd, ".pi/rules/rule-a.md"))).toBe(true);
    expect(existsSync(join(cwd, ".pi/rules/rule-b.md"))).toBe(false);
    expect(report.created).toContain(".pi/rules/rule-a.md");
    expect(report.created).not.toContain(".pi/rules/rule-b.md");
    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    expect(agents).toContain(".pi/rules/rule-a.md");
    expect(agents).not.toContain(".pi/rules/rule-b.md");
  });
});
