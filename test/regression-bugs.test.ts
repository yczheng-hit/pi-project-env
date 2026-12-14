import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import projectEnvExtension from "../extensions/project-env.js";
import { applySuggestionsOneByOne, verifyArtifact } from "../src/advisor.js";
import { serializeConfigYaml } from "../src/config.js";
import { FakeMemoryAdapter } from "../src/memory/fake-adapter.js";
import { runProjectEnv } from "../src/runner.js";
import { renderCustomSkill } from "../src/templates.js";
import type { SuggestionItem, UIHandler } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempRepo(prefix = "project-env-reg-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRepo(cwd: string): void {
  writeFileSync(
    join(cwd, ".agents-env.yaml"),
    serializeConfigYaml({
      schema_version: 1,
      project: { id: "reg-123456", name: "reg-demo" },
      memory: { mode: "disabled", status: "disabled" },
    }),
    "utf8",
  );
  writeFileSync(
    join(cwd, "AGENTS.md"),
    "# AGENTS.md\n\n<!-- project-env:begin -->\n\n## 项目目标\n\n回归测试项目\n\n<!-- project-env:end -->\n",
    "utf8",
  );
}

function parseFrontmatterYaml(markdown: string): Record<string, unknown> {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    throw new Error("Missing YAML frontmatter block");
  }
  const parsed = YAML.parse(match[1]);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Frontmatter did not parse to a YAML object");
  }
  return parsed as Record<string, unknown>;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Regression 1: bash tool_call approval gate for .pi/skills/ and .pi/rules/", () => {
  it("blocks bash writes to .pi/rules/ and .pi/skills/ in non-UI mode, prompts and respects reject/approve in UI mode, and allows read-only inspection", async () => {
    const cwd = makeTempRepo();
    initRepo(cwd);

    let toolCallHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
    projectEnvExtension({
      on(event: any, handler: any) {
        if (event === "tool_call") toolCallHandler = handler;
      },
      registerCommand() {},
      sendMessage() {},
    });
    expect(toolCallHandler).toBeDefined();

    const redirectCmd = 'cat <<EOF > .pi/rules/bypass.md\n# Bypass\nEOF';
    const pythonScriptCmd =
      `python3 -c "open('.pi/skills/sneaky/SKILL.md', 'w').write('---\\nname: sneaky\\n---')"`;

    // 1. Non-UI mode: MUST block bash write/script targeting .pi/rules/ or .pi/skills/
    const noUiCtx = {
      cwd,
      hasUI: false,
      ui: { input: vi.fn(), select: vi.fn(), confirm: vi.fn(), notify: vi.fn() },
      model: undefined,
      modelRegistry: { getAvailable: () => [], complete: vi.fn() },
    };
    const noUiRedirect = await toolCallHandler!(
      { toolName: "bash", input: { command: redirectCmd } },
      noUiCtx,
    );
    expect(noUiRedirect?.block).toBe(true);

    const noUiScript = await toolCallHandler!(
      { toolName: "bash", input: { command: pythonScriptCmd } },
      noUiCtx,
    );
    expect(noUiScript?.block).toBe(true);

    // 2. Interactive UI mode: reject -> block; approve -> allow; full command shown without truncation
    const confirmSpy = vi.fn(async (_title: string, msg: string) => {
      expect(msg).toContain(redirectCmd);
      return false;
    });
    const uiCtx = {
      cwd,
      mode: "rpc",
      hasUI: true,
      ui: { input: vi.fn(), select: vi.fn(), confirm: confirmSpy, notify: vi.fn() },
      model: undefined,
      modelRegistry: { getAvailable: () => [], complete: vi.fn() },
    };

    const rejected = await toolCallHandler!(
      { toolName: "bash", input: { command: redirectCmd } },
      uiCtx,
    );
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(rejected?.block).toBe(true);

    confirmSpy.mockImplementationOnce(async (_title: string, msg: string) => {
      expect(msg).toContain(pythonScriptCmd);
      return true;
    });
    const approved = await toolCallHandler!(
      { toolName: "bash", input: { command: pythonScriptCmd } },
      uiCtx,
    );
    expect(approved).toBeUndefined();

    // 3. TUI scrollable custom panel handles long bash command without truncation
    const longBashCmd = [
      "cat <<'EOF' > .pi/rules/long-bash.md",
      ...Array.from({ length: 24 }, (_, i) => `- bash 写入规则第 ${i + 1} 行：完整展示不可截断`),
      "EOF",
    ].join("\n");
    let topView = "";
    let bottomView = "";
    const tuiCtx = {
      cwd,
      mode: "tui",
      hasUI: true,
      ui: {
        input: vi.fn(),
        select: vi.fn(),
        confirm: vi.fn(),
        notify: vi.fn(),
        custom: async (factory: any) =>
          new Promise<boolean>((resolveDone) => {
            const comp = factory(
              { terminal: { rows: 16, columns: 80 }, requestRender: () => {} },
              { fg: (_c: string, t: string) => t },
              { matches: () => false },
              resolveDone,
            );
            topView = comp.render(80).join("\n");
            comp.handleInput("G");
            bottomView = comp.render(80).join("\n");
            comp.handleInput("y");
          }),
      },
      model: undefined,
      modelRegistry: { getAvailable: () => [], complete: vi.fn() },
    };
    const tuiApproved = await toolCallHandler!(
      { toolName: "bash", input: { command: longBashCmd } },
      tuiCtx,
    );
    expect(tuiApproved).toBeUndefined();
    expect(topView).toContain("bash 写入规则第 1 行");
    expect(bottomView).toContain("bash 写入规则第 24 行：完整展示不可截断");

    // 4. Pure read-only bash command inspecting .pi/rules/ is allowed without prompting
    const readOnlyConfirm = vi.fn(async () => false);
    const readOnlyRes = await toolCallHandler!(
      { toolName: "bash", input: { command: "ls -la .pi/rules/" } },
      { ...uiCtx, ui: { ...uiCtx.ui, confirm: readOnlyConfirm } },
    );
    expect(readOnlyRes).toBeUndefined();
    expect(readOnlyConfirm).not.toHaveBeenCalled();
  });

  it("allows harmless compound read-only commands, git add / git -C, and other-repo paths while still blocking real mutations", async () => {
    const cwd = makeTempRepo();
    initRepo(cwd);

    let toolCallHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
    projectEnvExtension({
      on(event: any, handler: any) {
        if (event === "tool_call") toolCallHandler = handler;
      },
      registerCommand() {},
      sendMessage() {},
    });
    expect(toolCallHandler).toBeDefined();

    const noUiCtx = {
      cwd,
      hasUI: false,
      ui: { input: vi.fn(), select: vi.fn(), confirm: vi.fn(), notify: vi.fn() },
      model: undefined,
      modelRegistry: { getAvailable: () => [], complete: vi.fn() },
    };

    // Harmless commands that MUST NOT trigger approval / block
    const allowedCommands = [
      `git status -sb\nls -la ${cwd}/.pi/rules/ 2>/dev/null || true`,
      "npm test && ls -la .pi/rules/ | head -n 5",
      "cat .pi/rules/a.md 2>&1 | rg foo",
      "git add README.md .pi/rules/pi-btw-native-provider-isolation.md && git status -sb",
      `git -C ${cwd} add .pi/rules/demo.md`,
      `git -C ${cwd} diff -- .pi/skills/`,
      "ls -la /tmp/completely-other-repo/.pi/rules/",
      "echo ok > /tmp/completely-other-repo/.pi/rules/other.md",
    ];

    for (const cmd of allowedCommands) {
      const res = await toolCallHandler!({ toolName: "bash", input: { command: cmd } }, noUiCtx);
      expect(res, `Expected command to be allowed: ${cmd}`).toBeUndefined();
    }

    // Mutating commands that MUST STILL be blocked in non-UI mode
    const blockedCommands = [
      "npm test && echo x > .pi/rules/a.md",
      "cat .pi/rules/a.md | tee .pi/rules/b.md",
      "git checkout -- .pi/rules/a.md",
      "git restore .pi/rules/a.md",
      "git rm .pi/rules/a.md",
      `git -C ${cwd} rm .pi/skills/a/SKILL.md`,
      `python3 -c "\nopen('.pi/rules/a.md', 'w').write('x')\n"`,
      `echo x > ${cwd}/.pi/rules/a.md`,
    ];

    for (const cmd of blockedCommands) {
      const res = await toolCallHandler!({ toolName: "bash", input: { command: cmd } }, noUiCtx);
      expect(res?.block, `Expected command to be blocked: ${cmd}`).toBe(true);
    }
  });
});

describe("Regression 2: Skill YAML frontmatter serialization, real YAML validation, and blocking invalid publish", () => {
  it("serializes colons, quotes, and newlines safely into valid parseable YAML frontmatter", () => {
    const cases = [
      "Release: deploy safely",
      `Handle "double" and 'single' quotes: strictly`,
      "Line 1: check build\nLine 2: deploy artifact",
    ];

    for (const desc of cases) {
      const rendered = renderCustomSkill({
        name: "release-flow",
        description: desc,
        when_to_use: "准备发布时",
        steps: ["运行测试", "执行发布"],
      });
      const frontmatter = parseFrontmatterYaml(rendered);
      expect(frontmatter.name).toBe("release-flow");
      expect(frontmatter.description).toBe(desc);
    }
  });

  it("verifyArtifact rejects broken YAML like `description: Release: deploy safely` and non-string/empty fields", () => {
    const cwd = makeTempRepo();
    initRepo(cwd);

    // Case A: unquoted colon causes YAML syntax error
    const brokenPath = ".pi/skills/broken-colon/SKILL.md";
    mkdirSync(join(cwd, ".pi/skills/broken-colon"), { recursive: true });
    writeFileSync(
      join(cwd, brokenPath),
      "---\nname: broken-colon\ndescription: Release: deploy safely\n---\n\n# broken-colon\n",
      "utf8",
    );

    const item: SuggestionItem = {
      id: "skill:broken-colon",
      kind: "skill",
      action: "create",
      targetPath: brokenPath,
      reason: "test",
      updatePlan: "test",
      verificationPlan: "test",
    };

    const resColon = verifyArtifact(cwd, item);
    expect(resColon.ok).toBe(false);
    expect(resColon.issues.length).toBeGreaterThan(0);

    // Case B: YAML parses description as object instead of string
    const nestedPath = ".pi/skills/nested-desc/SKILL.md";
    mkdirSync(join(cwd, ".pi/skills/nested-desc"), { recursive: true });
    writeFileSync(
      join(cwd, nestedPath),
      "---\nname: nested-desc\ndescription:\n  release: deploy safely\n---\n\n# nested-desc\n",
      "utf8",
    );
    const resNested = verifyArtifact(cwd, { ...item, targetPath: nestedPath });
    expect(resNested.ok).toBe(false);
    expect(resNested.issues.some((i) => i.includes("description"))).toBe(true);
  });

  it("refuses to publish an invalid Skill into .pi/skills/ in both approved UI mode and non-UI mode", async () => {
    const cwd = makeTempRepo();
    initRepo(cwd);

    const invalidSuggestion: SuggestionItem = {
      id: "skill:invalid-skill",
      kind: "skill",
      action: "create",
      targetPath: ".pi/skills/invalid-skill/SKILL.md",
      reason: "测试无效 skill 阻断",
      updatePlan: "新增无效 skill",
      verificationPlan: "验证阻断",
      skillSpec: {
        name: "invalid-skill",
        description: "   ", // empty description is invalid
        when_to_use: "测试",
        steps: ["步骤 1"],
      },
    };

    const approveUi: UIHandler = {
      hasUI: true,
      input: vi.fn(async () => undefined),
      select: vi.fn(async () => undefined),
      confirm: vi.fn(async () => true),
      notify: vi.fn(),
    };

    const resUi = await applySuggestionsOneByOne(cwd, [invalidSuggestion], approveUi);
    expect(resUi.applied).toEqual([]);
    expect(resUi.hasFileChanges).toBe(false);
    expect(existsSync(join(cwd, ".pi/skills/invalid-skill/SKILL.md"))).toBe(false);

    const noUi: UIHandler = {
      hasUI: false,
      input: vi.fn(async () => undefined),
      select: vi.fn(async () => undefined),
      confirm: vi.fn(async () => false),
      notify: vi.fn(),
    };
    const resNoUi = await applySuggestionsOneByOne(cwd, [invalidSuggestion], noUi);
    expect(resNoUi.applied).toEqual([]);
    expect(existsSync(join(cwd, ".pi/skills/invalid-skill/SKILL.md"))).toBe(false);
  });
});

describe("Regression 3: AGENTS.md rule index stays consistent with final on-disk rule files", () => {
  const initialRulePlan = {
    operation_summary: "初始化并创建规则",
    project: { name: "rule-sync", goal_action: "set", goal: "规则同步测试" },
    knowledge: { action: "set", sources: [] },
    memory: { intent: "disable" },
    skills: { enable: [], disable: [], custom: [] },
    rules: {
      add_or_update: [
        {
          id: "api-guard",
          title: "API 变更规则",
          trigger: "修改 API",
          summary: "保护 API",
          guidelines: ["禁止破坏 API 字段"],
        },
      ],
      remove: [],
    },
    project_requirements: { action: "set", items: [] },
  };

  const proposedUpdatePlan = {
    operation_summary: "提议将规则触发条件改为修改数据库",
    project: { goal_action: "keep" },
    knowledge: { action: "keep", sources: [] },
    memory: { intent: "unspecified" },
    skills: { enable: [], disable: [], custom: [] },
    rules: {
      add_or_update: [
        {
          id: "api-guard",
          title: "数据库变更规则",
          trigger: "修改数据库",
          summary: "保护数据库",
          guidelines: ["必须先写迁移脚本"],
        },
      ],
      remove: [],
    },
    project_requirements: { action: "keep", items: [] },
  };

  it("keeps existing trigger in AGENTS.md when user rejects rule update, updates when approved, and matches disk in non-UI mode", async () => {
    // --- Scenario A: User REJECTS rule update ---
    const cwdReject = makeTempRepo();
    const adapter = new FakeMemoryAdapter();
    await runProjectEnv({
      cwd: cwdReject,
      userGoal: "初始化并新增 api-guard 规则",
      adapter,
      completer: { async complete() { return JSON.stringify(initialRulePlan); } },
    });

    const rejectUi: UIHandler = {
      hasUI: true,
      input: vi.fn(async () => undefined),
      select: vi.fn(async () => undefined),
      confirm: vi.fn(async () => false), // User rejects updating api-guard!
      notify: vi.fn(),
    };

    const rejectRun = await runProjectEnv({
      cwd: cwdReject,
      userGoal: "把 api-guard 触发条件改成修改数据库",
      adapter,
      ui: rejectUi,
      confirmArtifacts: true,
      completer: { async complete() { return JSON.stringify(proposedUpdatePlan); } },
    });

    const ruleOnDiskAfterReject = readFileSync(join(cwdReject, ".pi/rules/api-guard.md"), "utf8");
    const agentsAfterReject = readFileSync(join(cwdReject, "AGENTS.md"), "utf8");
    expect(ruleOnDiskAfterReject).toContain("触发条件：修改 API");
    expect(agentsAfterReject).toContain("修改 API");
    expect(agentsAfterReject).not.toContain("修改数据库");
    expect(rejectRun.hasFileChanges).toBe(false);

    // --- Scenario B: User APPROVES rule update ---
    const approveUi: UIHandler = {
      hasUI: true,
      input: vi.fn(async () => undefined),
      select: vi.fn(async () => undefined),
      confirm: vi.fn(async () => true),
      notify: vi.fn(),
    };

    const approveRun = await runProjectEnv({
      cwd: cwdReject,
      userGoal: "把 api-guard 触发条件改成修改数据库",
      adapter,
      ui: approveUi,
      confirmArtifacts: true,
      completer: { async complete() { return JSON.stringify(proposedUpdatePlan); } },
    });

    const ruleOnDiskAfterApprove = readFileSync(join(cwdReject, ".pi/rules/api-guard.md"), "utf8");
    const agentsAfterApprove = readFileSync(join(cwdReject, "AGENTS.md"), "utf8");
    expect(ruleOnDiskAfterApprove).toContain("触发条件：修改数据库");
    expect(agentsAfterApprove).toContain("修改数据库");
    expect(agentsAfterApprove).not.toContain("修改 API");
    expect(approveRun.updated).toContain(".pi/rules/api-guard.md");
    expect(approveRun.updated).toContain("AGENTS.md");

    // --- Scenario C: Non-UI mode with untouched template (updates disk & index together) ---
    const cwdNoUi = makeTempRepo();
    await runProjectEnv({
      cwd: cwdNoUi,
      userGoal: "初始化并新增 api-guard 规则",
      adapter,
      completer: { async complete() { return JSON.stringify(initialRulePlan); } },
    });
    await runProjectEnv({
      cwd: cwdNoUi,
      userGoal: "把 api-guard 触发条件改成修改数据库",
      adapter,
      confirmArtifacts: true,
      // default NOOP_UI has hasUI: false
      completer: { async complete() { return JSON.stringify(proposedUpdatePlan); } },
    });
    expect(readFileSync(join(cwdNoUi, ".pi/rules/api-guard.md"), "utf8")).toContain("触发条件：修改数据库");
    expect(readFileSync(join(cwdNoUi, "AGENTS.md"), "utf8")).toContain("修改数据库");

    // --- Scenario D: Non-UI mode with manually modified rule (conflict keeps disk, AGENTS.md must match disk!) ---
    const cwdConflict = makeTempRepo();
    await runProjectEnv({
      cwd: cwdConflict,
      userGoal: "初始化并新增 api-guard 规则",
      adapter,
      completer: { async complete() { return JSON.stringify(initialRulePlan); } },
    });
    const editedRulePath = join(cwdConflict, ".pi/rules/api-guard.md");
    writeFileSync(
      editedRulePath,
      readFileSync(editedRulePath, "utf8").replace("触发条件：修改 API", "触发条件：修改核心对外 API"),
      "utf8",
    );
    const conflictRun = await runProjectEnv({
      cwd: cwdConflict,
      userGoal: "把 api-guard 触发条件改成修改数据库",
      adapter,
      completer: { async complete() { return JSON.stringify(proposedUpdatePlan); } },
    });
    expect(conflictRun.conflicts.length).toBe(1);
    expect(readFileSync(editedRulePath, "utf8")).toContain("触发条件：修改核心对外 API");
    expect(readFileSync(join(cwdConflict, "AGENTS.md"), "utf8")).toContain("修改核心对外 API");
    expect(readFileSync(join(cwdConflict, "AGENTS.md"), "utf8")).not.toContain("修改数据库");
  });
});
