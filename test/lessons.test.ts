import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import projectEnvExtension from "../extensions/project-env.js";
import { applySuggestionsOneByOne } from "../src/advisor.js";
import {
  PROJECT_ENV_LESSON_EVENT,
  ingestLessonCandidates,
} from "../src/lessons.js";
import { scanRepository } from "../src/scanner.js";
import type { LessonHandoffPayload, MemoryLessonSpec, UIHandler } from "../src/types.js";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "project-env-lessons-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, ".agents-env.yaml"),
    [
      "schema_version: 1",
      "project:",
      "  id: demo-lessons",
      "  name: demo-lessons",
      "memory:",
      "  mode: disabled",
      "  status: disabled",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "AGENTS.md"),
    "# Demo\n\n<!-- project-env:begin -->\n<!-- project-env:end -->\n",
    "utf8",
  );
  mkdirSync(join(dir, ".pi", "rules"), { recursive: true });
  writeFileSync(
    join(dir, ".pi", "rules", "pi-btw-native-provider-isolation.md"),
    [
      "# Pi BTW 子会话原生 Provider 隔离与零宿主补丁约束",
      "",
      "- 触发条件：修改 tools/pi-btw-split 子会话创建或 Provider 绑定",
      "- 规则摘要：禁止魔改宿主或第三方混淆包，子会话必须使用独立 Provider 实例。",
      "",
      "## 具体要求",
      "- 通过独立的 DefaultResourceLoader 重新加载对应 Provider 扩展。",
      "",
    ].join("\n"),
    "utf8",
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("BTW -> project-env structured lesson handoff", () => {
  it("blocks unverified hypotheses, deduplicates & updates existing rules, and routes check_or_test & memory cleanly", async () => {
    const cwd = createTempRepo();
    writeFileSync(
      join(cwd, ".pi", "basic-memory.json"),
      JSON.stringify({ transport: "cli", project: "pi-setup-dev" }),
      "utf8",
    );

    const payload: LessonHandoffPayload = {
      cwd,
      source: "btw",
      presetRole: "btw-grill",
      createdAt: "2026-12-14T08:00:00Z",
      candidates: [
        // 1. Confirmed recurrence matching existing rule -> update-first + not_recalled trigger expansion
        {
          title: "BTW Readonly Tool Allowlist Re-application",
          slug: "provider-tool-leak",
          problem: "Provider extension injected private sidekick tool into BTW readonly session",
          evidence: "Reproduced in native-provider-isolation.test.mjs after bindExtensions()",
          cause: "setActiveToolsByName was only called before bindExtensions",
          applicability: "排查第三方原生 Provider 私有工具泄漏到只读子会话",
          nextAction: "在 bindExtensions 后再次调用 session.setActiveToolsByName 收紧只读白名单",
          verification: "原场景：provider 注入工具被拦截；相似场景：第二原生 provider；不应触发：无 provider 扩展的普通回合",
          status: "confirmed",
          recommendedTarget: "rule",
          recurrenceDiagnosis: "not_recalled",
          relatedExisting: ".pi/rules/pi-btw-native-provider-isolation.md",
        },
        // 2. Unverified exploratory hypothesis -> must NOT be upgraded to formal Rule
        {
          title: "Unverified latency guess",
          problem: "Maybe socket flush adds 10ms",
          evidence: "No benchmark yet",
          cause: "Speculation during /btw-next",
          applicability: "IPC transport",
          nextAction: "Rewrite framing",
          verification: "Benchmark later",
          status: "unverified",
          recommendedTarget: "rule",
        },
        // 3. Confirmed automated check/test -> routed to automatedCheckNotes, not prose rule
        {
          title: "Enforce readonly tool allowlist in CI test",
          problem: "Manual inspection missed new tool added to readonly mode",
          evidence: "test/btw-next.test.mjs caught exact tool list change",
          cause: "Only deterministic test can guarantee no write tool leaks",
          applicability: "Any change to BTW_TOOLS_BY_MODE or customTools",
          nextAction: "Keep exact sorted allowlist assertion in test/btw-next.test.mjs",
          verification: "Run npm test in tools/pi-btw-split",
          status: "confirmed",
          recommendedTarget: "check_or_test",
        },
        // 4. Confirmed memory lesson -> queued for explicit preview & approval via basic-memory.json store
        {
          title: "Why .agents-env.yaml stayed disabled while .pi/basic-memory.json stayed bound",
          slug: "memory-config-history",
          problem: "Two config files had different memory states",
          evidence: "Checked .agents-env.yaml and .pi/basic-memory.json",
          cause: "Basic Memory Pi package was configured independently of project-env",
          applicability: "Debugging memory recall sources in my-dev-setup",
          nextAction: "Inspect both files read-only before deciding whether to unify",
          verification: "Verify neither file is mutated during read-only recall",
          status: "confirmed",
          recommendedTarget: "memory",
        },
      ],
    };

    const snapshot = scanRepository(cwd);
    const result = ingestLessonCandidates(cwd, payload, snapshot);

    expect(result.heldUnverified).toHaveLength(1);
    expect(result.heldUnverified[0].title).toBe("Unverified latency guess");
    expect(result.automatedCheckNotes).toHaveLength(1);
    expect(result.automatedCheckNotes[0].title).toContain("CI test");
    expect(result.suggestions).toHaveLength(2);

    const ruleItem = result.suggestions.find((s) => s.kind === "rule");
    expect(ruleItem?.action).toBe("update");
    expect(ruleItem?.targetPath).toBe(".pi/rules/pi-btw-native-provider-isolation.md");
    expect(ruleItem?.ruleSpec?.trigger).toContain("排查第三方原生 Provider 私有工具泄漏到只读子会话");
    expect(ruleItem?.ruleSpec?.guidelines.some((g) => g.includes("setActiveToolsByName"))).toBe(true);
    expect(ruleItem?.reason).toContain("没有召回");

    const memItem = result.suggestions.find((s) => s.kind === "memory");
    expect(memItem?.memorySpec?.store).toBe("pi-setup-dev");
    expect(memItem?.memorySpec?.content).toContain("## 核实证据");

    // Apply both via existing one-by-one approval flow (zero truncation preview, injectable memory writer)
    const writtenMemories: MemoryLessonSpec[] = [];
    const seenPreviews: string[] = [];
    const ui: UIHandler = {
      hasUI: true,
      input: async () => undefined,
      select: async () => undefined,
      confirm: async (_title, message) => {
        seenPreviews.push(message);
        return true;
      },
      notify: () => {},
    };

    const applied = await applySuggestionsOneByOne(cwd, result.suggestions, ui, {
      writeMemory: (spec) => {
        writtenMemories.push(spec);
      },
    });

    expect(applied.applied).toHaveLength(2);
    expect(writtenMemories).toHaveLength(1);
    expect(writtenMemories[0].store).toBe("pi-setup-dev");
    // Preview contained full diff and full lesson metadata without truncation
    expect(seenPreviews[0]).toContain("完整变更差异 (diff)");
    expect(seenPreviews[0]).toContain("状态：已确认");
    expect(seenPreviews[0]).toContain("验证方法：");
    expect(seenPreviews[1]).toContain("## 验证方法");

    const updatedRule = readFileSync(join(cwd, ".pi", "rules", "pi-btw-native-provider-isolation.md"), "utf8");
    expect(updatedRule).toContain("setActiveToolsByName");
  });

  it("receives BTW lesson handoff over pi.events and reuses scrollable /project-env apply approval UI", async () => {
    const cwd = createTempRepo();
    const eventListeners = new Map<string, (data: unknown) => void>();
    const lifecycleHandlers = new Map<string, (event: any, ctx: any) => any>();
    const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
    const appendedEntries: Array<{ customType: string; data: any }> = [];
    const widgetCalls: Array<string[] | undefined> = [];

    projectEnvExtension({
      on: (event: string, handler: any) => lifecycleHandlers.set(event, handler),
      events: {
        on: (channel, handler) => {
          eventListeners.set(channel, handler);
        },
      },
      registerEntryRenderer: () => {},
      appendEntry: (customType, data) => appendedEntries.push({ customType, data }),
      registerCommand: (name, opts) => commands.set(name, opts.handler),
      sendMessage: () => {},
    });

    let reloaded = false;
    let scrolledToBottom = false;
    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      model: undefined,
      modelRegistry: { getAvailable: () => [], complete: async () => ({}) },
      sessionManager: { getEntries: () => [], getBranch: () => [] },
      waitForIdle: async () => {},
      reload: async () => {
        reloaded = true;
      },
      ui: {
        input: async () => undefined,
        select: async () => undefined,
        confirm: async () => false,
        notify: () => {},
        setWidget: (_key: string, content: string[] | undefined) => widgetCalls.push(content),
        // Simulate finite-height TUI scrollable approval panel: jump to bottom ('G') then approve ('y')
        custom: async <T,>(factory: any): Promise<T> => {
          return await new Promise<T>((resolve) => {
            const comp = factory(
              { requestRender: () => {}, terminal: { rows: 16, columns: 90 } },
              { fg: (_c: string, t: string) => t },
              { matches: () => false },
              (val: T) => resolve(val),
            );
            const topView = comp.render(90).join("\n");
            expect(topView).toContain("行 1-");
            comp.handleInput?.("G");
            const bottomView = comp.render(90).join("\n");
            scrolledToBottom = bottomView.includes("setActiveToolsByName");
            comp.handleInput?.("y");
          });
        },
      },
    };

    await lifecycleHandlers.get("session_start")?.({}, ctx);
    const handler = eventListeners.get(PROJECT_ENV_LESSON_EVENT);
    expect(handler).toBeDefined();

    handler!({
      cwd,
      source: "btw",
      presetRole: "btw-grill",
      createdAt: "2026-12-14T08:00:00Z",
      candidates: [
        {
          title: "BTW Readonly Tool Allowlist Re-application",
          problem: "Provider extension leaked sidekick tool",
          evidence: "Confirmed by unit test",
          cause: "Missing second setActiveToolsByName after bindExtensions",
          applicability: "修改 tools/pi-btw-split 子会话创建或 Provider 绑定",
          nextAction: "bindExtensions 后重新调用 session.setActiveToolsByName 收紧白名单",
          verification: "原场景、相似场景与不应触发场景均通过单测",
          status: "confirmed",
          recommendedTarget: "rule",
          recurrenceDiagnosis: "vague_rule",
          relatedExisting: ".pi/rules/pi-btw-native-provider-isolation.md",
        },
      ],
    });

    // Suggestion card + widget updated without polluting main chat
    expect(appendedEntries.some((e) => e.customType === "project-env-suggestion")).toBe(true);
    expect(widgetCalls.at(-1)?.[0]).toContain("/project-env apply");

    // Existing `/project-env apply` command reviews & approves the queued lesson
    await commands.get("project-env")!("apply", ctx);
    expect(scrolledToBottom).toBe(true);
    expect(reloaded).toBe(true);
    expect(readFileSync(join(cwd, ".pi", "rules", "pi-btw-native-provider-isolation.md"), "utf8")).toContain(
      "setActiveToolsByName",
    );
  });
});
