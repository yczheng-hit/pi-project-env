import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import projectEnvExtension from "../extensions/project-env.js";
import { deriveMemoryStoreName, deriveProjectId, parseConfigYaml, serializeConfigYaml } from "../src/config.js";
import { FakeMemoryAdapter } from "../src/memory/fake-adapter.js";
import type { ModelCompleter } from "../src/planner.js";
import { runProjectEnv } from "../src/runner.js";
import { buildRuntimePromptSection } from "../src/runtime.js";
import type { UIHandler } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempRepo(prefix = "project-env-it-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function staticCompleter(planObj: Record<string, unknown>): ModelCompleter {
  return {
    async complete() {
      return JSON.stringify(planObj);
    },
  };
}

function scriptedCompleter(responses: Array<Record<string, unknown>>): ModelCompleter {
  let idx = 0;
  return {
    async complete() {
      const next = responses[Math.min(idx, responses.length - 1)];
      idx += 1;
      return JSON.stringify(next);
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("/project-env integration scenarios", () => {
  it("1. empty repo with no memory (default disabled policy)", async () => {
    const cwd = makeTempRepo();
    const adapter = new FakeMemoryAdapter();

    const report = await runProjectEnv({
      cwd,
      userGoal: "初始化一个基础 AI 开发环境",
      adapter,
      defaultMemoryPolicy: "disabled",
      completer: staticCompleter({
        operation_summary: "初始化空仓库基础环境",
        project: { goal_action: "set", goal: "" },
        knowledge: { action: "set", sources: [] },
        memory: { intent: "unspecified" },
        skills: { enable: [], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "set", items: [] },
      }),
    });

    expect(report.mode).toBe("init");
    expect(report.hasFileChanges).toBe(true);
    expect(report.projectGoal).toBe("");
    expect("goal" in report.config.project).toBe(false);
    expect(report.config.memory?.mode).toBe("disabled");
    expect(report.config.memory?.status).toBe("disabled");
    expect(adapter.createCalls).toBe(0);

    // Empty .pi/skills and .pi/rules allowed; no boilerplate skills or memory steps in AGENTS.md
    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    expect(agents).toContain("## 项目目标");
    expect(agents).toContain("## 环境使用说明");
    expect(agents).toContain(".agents-env.yaml");
    expect(agents).not.toContain("### 可用 Skills");
    expect(agents).not.toContain("memory-workflow");
    expect(agents).not.toContain("项目写入库");
    expect(existsSync(join(cwd, ".pi/skills"))).toBe(false);
  });

  it("2. default policy create_project creates store and reuses binding on repeat; prompts on ownership conflict", async () => {
    const cwd = makeTempRepo();
    const adapter = new FakeMemoryAdapter();

    const plan = {
      operation_summary: "初始化开发环境",
      project: { name: "alpha-cli", goal_action: "set", goal: "构建命令行工具" },
      knowledge: { action: "set", sources: [] },
      memory: { intent: "unspecified" },
      skills: { enable: ["dev-workflow"], disable: [], custom: [] },
      rules: { add_or_update: [], remove: [] },
      project_requirements: { action: "set", items: [] },
    };

    const first = await runProjectEnv({
      cwd,
      userGoal: "建立开发环境",
      adapter,
      defaultMemoryPolicy: "create_project",
      completer: staticCompleter(plan),
    });

    const expectedStore = deriveMemoryStoreName(first.config.project.id);
    expect(first.config.memory?.mode).toBe("create");
    expect(first.config.memory?.status).toBe("ready");
    expect(first.config.memory?.write_store).toBe(expectedStore);
    expect(adapter.createCalls).toBe(1);
    expect(existsSync(join(cwd, ".pi/skills/memory-workflow/SKILL.md"))).toBe(true);

    // Second run with same intent should reuse existing confirmed binding without creating again.
    const second = await runProjectEnv({
      cwd,
      userGoal: "建立开发环境",
      adapter,
      defaultMemoryPolicy: "create_project",
      completer: staticCompleter({
        operation_summary: "检查环境",
        project: { goal_action: "keep" },
        knowledge: { action: "keep", sources: [] },
        memory: { intent: "create" },
        skills: { enable: ["dev-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "keep", items: [] },
      }),
    });

    expect(adapter.createCalls).toBe(1);
    expect(second.hasFileChanges).toBe(false);

    // Ownership conflict scenario in a fresh repo when same-name store exists without matching project.id
    const cwd2 = makeTempRepo();
    const pid2 = deriveProjectId(cwd2);
    const conflictName = deriveMemoryStoreName(pid2);
    const conflictAdapter = new FakeMemoryAdapter({
      initialStores: [{ name: conflictName, path: "/other/store" }], // no ownerProjectId
    });

    const uiRename: UIHandler = {
      hasUI: true,
      async select(_title, options) {
        return options.find((o) => o.includes("换一个名称"));
      },
      async input() {
        return `${conflictName}-custom`;
      },
      async confirm() {
        return false;
      },
      notify() {},
    };

    const conflictRun = await runProjectEnv({
      cwd: cwd2,
      userGoal: "创建项目记忆库",
      adapter: conflictAdapter,
      completer: staticCompleter({
        operation_summary: "创建项目记忆库",
        project: { goal_action: "set", goal: "" },
        knowledge: { action: "set", sources: [] },
        memory: { intent: "create" },
        skills: { enable: [], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "set", items: [] },
      }),
      ui: uiRename,
    });

    expect(conflictRun.config.memory?.status).toBe("ready");
    expect(conflictRun.config.memory?.write_store).toBe(`${conflictName}-custom`);
    expect(conflictAdapter.createCalls).toBe(1);
  });

  it("3. bind existing write store + multiple read-only stores; errors on missing store without creating it", async () => {
    const cwd = makeTempRepo();
    const adapter = new FakeMemoryAdapter({
      initialStores: [
        { name: "order-proj-mem" },
        { name: "team-shared-mem" },
        { name: "platform-arch-mem" },
      ],
    });

    const okRun = await runProjectEnv({
      cwd,
      userGoal: "绑定 order-proj-mem 作为项目写库，并接入 team-shared-mem 和 platform-arch-mem 只读查询",
      adapter,
      completer: staticCompleter({
        operation_summary: "绑定已有项目库和多个只读库",
        project: { name: "order-service", goal_action: "set", goal: "订单服务" },
        knowledge: { action: "set", sources: [] },
        memory: {
          intent: "bind",
          write_store: "order-proj-mem",
          read_only_stores: ["team-shared-mem", "platform-arch-mem"],
        },
        skills: { enable: ["dev-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "set", items: [] },
      }),
    });

    expect(okRun.config.memory?.status).toBe("ready");
    expect(okRun.config.memory?.write_store).toBe("order-proj-mem");
    expect(okRun.config.memory?.read_only_stores).toEqual([
      "team-shared-mem",
      "platform-arch-mem",
    ]);
    expect(adapter.createCalls).toBe(0);

    // Missing store must be reported explicitly and never auto-created.
    const cwdMissing = makeTempRepo();
    const missingRun = await runProjectEnv({
      cwd: cwdMissing,
      userGoal: "绑定不存在的 ghost-mem 库",
      adapter,
      completer: staticCompleter({
        operation_summary: "绑定已有记忆库",
        project: { goal_action: "set", goal: "" },
        knowledge: { action: "set", sources: [] },
        memory: { intent: "bind", write_store: "ghost-mem", read_only_stores: ["missing-ro"] },
        skills: { enable: [], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "set", items: [] },
      }),
    });

    expect(missingRun.config.memory?.status).toBe("failed");
    expect(missingRun.config.memory?.error).toContain("ghost-mem");
    expect(missingRun.config.memory?.error).toContain("missing-ro");
    expect(adapter.createCalls).toBe(0);
    expect(adapter.getAllStoresForTest().some((s) => s.name === "ghost-mem")).toBe(false);
  });

  it("4. explicit disable never creates store on init and never deletes backend data on update", async () => {
    const cwd = makeTempRepo();
    writeFileSync(join(cwd, "README.md"), "# PyCLI\nA Python CLI tool.\n", "utf8");
    writeFileSync(join(cwd, "pyproject.toml"), "[project]\nname = 'pycli'\n", "utf8");

    const adapter = new FakeMemoryAdapter({
      initialStores: [{ name: "existing-project-mem" }],
    });

    // Init with bound store first
    await runProjectEnv({
      cwd,
      userGoal: "初始化并绑定 existing-project-mem",
      adapter,
      completer: staticCompleter({
        operation_summary: "初始化并绑定记忆库",
        project: { name: "pycli", goal_action: "set", goal: "Python CLI 工具" },
        knowledge: { action: "set", sources: [{ type: "repo_doc", path: "README.md" }] },
        memory: { intent: "bind", write_store: "existing-project-mem" },
        skills: { enable: ["repo-docs-guide", "dev-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "set", items: [] },
      }),
    });

    // Now explicitly disable memory on update
    const disabled = await runProjectEnv({
      cwd,
      userGoal: "优先使用仓库文档，暂时不用记忆库",
      adapter,
      completer: staticCompleter({
        operation_summary: "禁用本项目记忆库",
        project: { goal_action: "keep" },
        knowledge: { action: "keep", sources: [] },
        memory: { intent: "disable" },
        skills: { enable: ["repo-docs-guide", "dev-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "keep", items: [] },
      }),
    });

    expect(disabled.config.memory?.mode).toBe("disabled");
    expect(disabled.config.memory?.status).toBe("disabled");
    // Backend data untouched
    expect(adapter.getAllStoresForTest().some((s) => s.name === "existing-project-mem")).toBe(true);
    // Stale memory-workflow skill MUST be removed from disk so Pi no longer auto-discovers it!
    expect(existsSync(join(cwd, ".pi/skills/memory-workflow/SKILL.md"))).toBe(false);
    expect(disabled.removed).toContain(".pi/skills/memory-workflow/SKILL.md");
    // AGENTS.md must not instruct querying/writing memory
    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    expect(agents).not.toContain("memory-workflow");
    expect(agents).not.toContain("项目写入库");
  });

  it("5. backend failure degrades gracefully, and retry after local write interruption reuses store by project.id", async () => {
    const cwd = makeTempRepo();
    const adapter = new FakeMemoryAdapter({
      available: false,
      unavailableReason: "basic-memory daemon unreachable",
    });

    const createPlan = {
      operation_summary: "为订单服务建立环境并创建项目记忆库",
      project: { name: "order-svc", goal_action: "set", goal: "电商订单服务" },
      knowledge: { action: "set", sources: [] },
      memory: { intent: "create" },
      skills: { enable: ["dev-workflow"], disable: [], custom: [] },
      rules: { add_or_update: [], remove: [] },
      project_requirements: { action: "set", items: [] },
    };

    // Attempt 1: backend offline -> rest of env still created, memory records mode=create + status=failed
    const failedRun = await runProjectEnv({
      cwd,
      userGoal: "为订单服务建立环境并创建项目记忆库",
      adapter,
      completer: staticCompleter(createPlan),
    });

    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(cwd, ".agents-env.yaml"))).toBe(true);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain("电商订单服务");
    expect(failedRun.config.memory?.mode).toBe("create");
    expect(failedRun.config.memory?.status).toBe("failed");
    expect(failedRun.config.memory?.write_store).toBe(
      deriveMemoryStoreName(failedRun.config.project.id),
    );
    expect(failedRun.pending.length).toBeGreaterThan(0);

    // Simulate: backend already created the store for this project.id before a local write interruption.
    adapter.available = true;
    await adapter.createStore({
      name: failedRun.config.memory!.write_store!,
      projectId: failedRun.config.project.id,
      projectName: "order-svc",
    });
    expect(adapter.createCalls).toBe(1);

    // Attempt 2: retry -> detects existing store via project.id and reuses it without calling createStore again!
    const retryRun = await runProjectEnv({
      cwd,
      userGoal: "重试创建项目记忆库",
      adapter,
      completer: staticCompleter({
        operation_summary: "重试项目记忆库创建",
        project: { goal_action: "keep" },
        knowledge: { action: "keep", sources: [] },
        memory: { intent: "create" },
        skills: { enable: ["dev-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "keep", items: [] },
      }),
    });

    expect(retryRun.config.memory?.status).toBe("ready");
    expect(retryRun.config.memory?.write_store).toBe(failedRun.config.memory?.write_store);
    expect(adapter.createCalls).toBe(1); // No duplicate store created!
    expect(existsSync(join(cwd, ".pi/skills/memory-workflow/SKILL.md"))).toBe(true);
  });

  it("6. incremental update preserves human AGENTS.md, user-owned rule/skill, unknown YAML fields, and project.goal", async () => {
    const cwd = makeTempRepo();
    writeFileSync(
      join(cwd, "AGENTS.md"),
      "# 团队手工指南\n\n务必先跑迁移脚本。\n\n<!-- project-env:begin -->\n\n## 项目目标\n\n维护核心订单履约服务\n\n<!-- project-env:end -->\n",
      "utf8",
    );
    mkdirSync(join(cwd, ".pi", "rules"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi", "rules", "team-custom.md"),
      "# 团队自定义安全规则\n\n- 触发条件：修改鉴权代码\n\n绝不记录明文密钥。\n",
      "utf8",
    );
    writeFileSync(
      join(cwd, ".agents-env.yaml"),
      serializeConfigYaml({
        schema_version: 1,
        project: { id: "order-abc123", name: "order-service" },
        memory: { mode: "disabled", status: "disabled" },
        custom_org_flag: "preserve-me",
      }),
      "utf8",
    );
    const report = await runProjectEnv({
      cwd,
      userGoal: "保留现有配置，增加一条公共 API 兼容性规则",
      adapter: new FakeMemoryAdapter(),
      completer: staticCompleter({
        operation_summary: "新增公共 API 兼容性规则",
        // Deliberately simulate LLM trying to overwrite goal without explicit request:
        project: {
          goal_action: "set",
          goal: "增加公共 API 兼容性规则",
          goal_explicitly_requested: false,
        },
        knowledge: { action: "keep", sources: [] },
        memory: { intent: "unspecified" },
        skills: { enable: [], disable: [], custom: [] },
        rules: {
          add_or_update: [
            {
              id: "public-api-compatibility",
              title: "公共 API 兼容性规则",
              trigger: "修改对外暴露的 HTTP 接口或导出函数签名",
              summary: "禁止破坏向后兼容性",
              guidelines: ["新增字段必须可选", "废弃字段至少保留一个大版本"],
            },
          ],
          remove: [],
        },
        project_requirements: { action: "keep", items: [] },
      }),
    });

    // Project goal in AGENTS.md must NOT be overwritten by configuration change!
    expect(report.projectGoal).toBe("维护核心订单履约服务");
    expect("goal" in report.config.project).toBe(false);
    expect(report.config.custom_org_flag).toBe("preserve-me");

    // User-owned rule skipped & preserved, new rule created
    expect(report.created).toContain(".pi/rules/public-api-compatibility.md");
    expect(report.preserved).toContain(".pi/rules/team-custom.md");
    expect(readFileSync(join(cwd, ".pi/rules/team-custom.md"), "utf8")).toContain("绝不记录明文密钥");

    // AGENTS.md preserves human content and lists trigger + existing path for both rules
    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    expect(agents).toContain("# 团队手工指南");
    expect(agents).toContain("务必先跑迁移脚本。");
    expect(agents).toContain(".pi/rules/public-api-compatibility.md");
    expect(agents).toContain(".pi/rules/team-custom.md");
    expect(agents).toContain("修改对外暴露的 HTTP 接口或导出函数签名");
  });

  it("7. detects manual edit conflict on template file, shows diff, keeps file by default and lets user choose", async () => {
    const cwd = makeTempRepo();
    const adapter = new FakeMemoryAdapter();

    // First run creates template rule
    await runProjectEnv({
      cwd,
      userGoal: "增加公共 API 兼容性规则",
      adapter,
      completer: staticCompleter({
        operation_summary: "创建公共 API 兼容性规则",
        project: { goal_action: "set", goal: "SDK 项目" },
        knowledge: { action: "set", sources: [] },
        memory: { intent: "disable" },
        skills: { enable: [], disable: [], custom: [] },
        rules: {
          add_or_update: [
            {
              id: "public-api-compatibility",
              title: "公共 API 兼容性规则",
              trigger: "修改公共接口",
              summary: "保持向后兼容",
              guidelines: ["禁止删除已有导出"],
            },
          ],
          remove: [],
        },
        project_requirements: { action: "set", items: [] },
      }),
    });

    // Human edits the template rule locally
    const rulePath = join(cwd, ".pi/rules/public-api-compatibility.md");
    const editedContent = readFileSync(rulePath, "utf8") + "- 人工补充：所有接口变更必须附带变更日志\n";
    writeFileSync(rulePath, editedContent, "utf8");

    // Second run tries to update the rule template with newer guidelines
    const notifySpy = vi.fn();
    const uiKeep: UIHandler = {
      hasUI: true,
      async select(_title, options) {
        return options.find((o) => o.includes("保留当前文件"));
      },
      async input() {
        return undefined;
      },
      async confirm() {
        return false;
      },
      notify: notifySpy,
    };

    const second = await runProjectEnv({
      cwd,
      userGoal: "更新公共 API 兼容性规则模板",
      adapter,
      ui: uiKeep,
      completer: staticCompleter({
        operation_summary: "升级公共 API 兼容性规则",
        project: { goal_action: "keep" },
        knowledge: { action: "keep", sources: [] },
        memory: { intent: "unspecified" },
        skills: { enable: [], disable: [], custom: [] },
        rules: {
          add_or_update: [
            {
              id: "public-api-compatibility",
              title: "公共 API 兼容性规则",
              trigger: "修改公共接口",
              summary: "保持向后兼容（v2）",
              guidelines: ["禁止删除已有导出", "版本升级需提供迁移脚本"],
            },
          ],
          remove: [],
        },
        project_requirements: { action: "keep", items: [] },
      }),
    });

    expect(second.conflicts.length).toBe(1);
    expect(second.conflicts[0].path).toBe(".pi/rules/public-api-compatibility.md");
    expect(second.conflicts[0].diff).toContain("- - 人工补充：所有接口变更必须附带变更日志".replace("- -", "--"));
    expect(second.conflicts[0].resolution).toBe("kept");
    expect(notifySpy).toHaveBeenCalled();
    // Local edit must remain intact!
    expect(readFileSync(rulePath, "utf8")).toBe(editedContent);
  });

  it("8. running twice with the same goal & repo state reports strictly zero changes on second run", async () => {
    const cwd = makeTempRepo();
    writeFileSync(join(cwd, "README.md"), "# Demo CLI\nA small Python CLI.\n", "utf8");
    writeFileSync(join(cwd, "pyproject.toml"), "[project]\nname='demo-cli'\n", "utf8");

    const adapter = new FakeMemoryAdapter();
    // Even if model slightly rewords description on the second run, result must remain zero-change!
    const completer = scriptedCompleter([
      {
        operation_summary: "初始化 Python CLI 开发环境",
        project: { name: "demo-cli", goal_action: "set", goal: "Python CLI 工具" },
        knowledge: {
          action: "set",
          sources: [{ type: "repo_doc", path: "README.md", description: "项目 README" }],
        },
        memory: { intent: "disable" },
        skills: { enable: ["repo-docs-guide", "dev-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "set", items: ["优先参考仓库文档"] },
      },
      {
        operation_summary: "再次确认 Python CLI 开发环境",
        project: { name: "demo-cli", goal_action: "keep" },
        knowledge: {
          action: "set",
          sources: [{ type: "repo_doc", path: "README.md", description: "换了措辞的文档说明" }],
        },
        memory: { intent: "disable" },
        skills: { enable: ["repo-docs-guide", "dev-workflow"], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "keep", items: [] },
      },
    ]);

    const run1 = await runProjectEnv({
      cwd,
      userGoal: "为这个 Python CLI 建立开发环境，优先使用仓库文档，暂时不用记忆库",
      adapter,
      completer,
    });
    expect(run1.hasFileChanges).toBe(true);
    expect(run1.created.length).toBeGreaterThan(0);

    const yamlBefore = readFileSync(join(cwd, ".agents-env.yaml"), "utf8");
    const agentsBefore = readFileSync(join(cwd, "AGENTS.md"), "utf8");

    const run2 = await runProjectEnv({
      cwd,
      userGoal: "为这个 Python CLI 建立开发环境，优先使用仓库文档，暂时不用记忆库",
      adapter,
      completer,
    });
    expect(run2.hasFileChanges).toBe(false);
    expect(run2.created).toEqual([]);
    expect(run2.updated).toEqual([]);
    expect(readFileSync(join(cwd, ".agents-env.yaml"), "utf8")).toBe(yamlBefore);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe(agentsBefore);
  });

  it("9. Pi extension entry asks fixed question on empty args and reloads only when files change", async () => {
    const cwd = makeTempRepo();
    let registeredHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
    const sentMessages: Array<{ content: string; customType: string }> = [];

    projectEnvExtension({
      registerCommand(name, opts) {
        if (name === "project-env") registeredHandler = opts.handler;
      },
      sendMessage(msg) {
        sentMessages.push({ content: msg.content, customType: msg.customType });
      },
    });

    expect(registeredHandler).toBeDefined();

    // Case A: empty args with UI -> asks exact fixed question
    const inputSpy = vi.fn(async () => "");
    const reloadSpy = vi.fn(async () => {});
    await registeredHandler!("", {
      cwd,
      hasUI: true,
      ui: {
        input: inputSpy,
        select: vi.fn(async () => undefined),
        confirm: vi.fn(async () => false),
        notify: vi.fn(),
      },
      model: { id: "test-model" },
      modelRegistry: {
        getAvailable: () => [{ id: "test-model" }],
        complete: vi.fn(),
      },
      waitForIdle: async () => {},
      reload: reloadSpy,
    });

    expect(inputSpy).toHaveBeenCalledWith(
      "你希望为这个项目创建或更新什么样的 AI 开发环境？",
      expect.any(String),
    );
    expect(reloadSpy).not.toHaveBeenCalled();

    // Case B: empty args without UI -> sends exact fixed question
    await registeredHandler!("   ", {
      cwd,
      hasUI: false,
      ui: {
        input: vi.fn(),
        select: vi.fn(),
        confirm: vi.fn(),
        notify: vi.fn(),
      },
      model: { id: "test-model" },
      modelRegistry: { getAvailable: () => [], complete: vi.fn() },
      waitForIdle: async () => {},
      reload: reloadSpy,
    });
    expect(sentMessages[0]?.content).toBe("你希望为这个项目创建或更新什么样的 AI 开发环境？");

    // Case C: real execution with modelRegistry.complete() -> creates files and calls ctx.reload(), repeat does NOT reload
    const completeSpy = vi.fn(async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            operation_summary: "初始化基础环境",
            project: { name: "ext-test", goal_action: "set", goal: "" },
            knowledge: { action: "set", sources: [] },
            memory: { intent: "disable" },
            skills: { enable: [], disable: [], custom: [] },
            rules: { add_or_update: [], remove: [] },
            project_requirements: { action: "set", items: [] },
          }),
        },
      ],
    }));

    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      ui: { input: vi.fn(), select: vi.fn(), confirm: vi.fn(), notify: vi.fn() },
      model: { id: "test-model" },
      modelRegistry: { getAvailable: () => [{ id: "test-model" }], complete: completeSpy },
      waitForIdle: async () => {},
      reload: reloadSpy,
    };
    await registeredHandler!("建立最小开发环境，不用记忆库", ctx);
    expect(completeSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(parseConfigYaml(readFileSync(join(cwd, ".agents-env.yaml"), "utf8"))?.memory?.mode).toBe(
      "disabled",
    );

    // Repeat same command -> zero changes -> ctx.reload() NOT called a second time
    await registeredHandler!("建立最小开发环境，不用记忆库", ctx);
    expect(completeSpy).toHaveBeenCalledTimes(2);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("10. normal template upgrade updates silently without false conflict, removes rules cleanly, and injects runtime context via before_agent_start", async () => {
    const cwd = makeTempRepo();
    writeFileSync(join(cwd, "README.md"), "# Order API\n", "utf8");
    const adapter = new FakeMemoryAdapter({
      initialStores: [{ name: "team-shared" }, { name: "platform-arch" }],
    });

    // Step 1: Init with README.md, one rule, and team-shared read-only memory
    const init = await runProjectEnv({
      cwd,
      userGoal: "初始化环境，优先用仓库文档，绑定只读团队库 team-shared，增加 api-rule",
      adapter,
      completer: staticCompleter({
        operation_summary: "初始化环境",
        project: { name: "order-api", goal_action: "set", goal: "订单网关 API" },
        knowledge: { action: "set", sources: [{ type: "repo_doc", path: "README.md" }] },
        memory: { intent: "bind", read_only_stores: ["team-shared"] },
        skills: { enable: [], disable: [], custom: [] },
        rules: {
          add_or_update: [
            {
              id: "api-rule",
              title: "API 规范",
              trigger: "修改 REST 路由",
              summary: "保持向后兼容",
              guidelines: ["禁止破坏字段类型"],
            },
          ],
          remove: [],
        },
        project_requirements: { action: "set", items: [] },
      }),
    });
    // No generic boilerplate skills created; only real memory-workflow Skill and requested rule
    expect(existsSync(join(cwd, ".pi/skills/dev-workflow/SKILL.md"))).toBe(false);
    expect(existsSync(join(cwd, ".pi/skills/repo-docs-guide/SKILL.md"))).toBe(false);
    expect(init.created).toContain(".pi/skills/memory-workflow/SKILL.md");
    expect(init.created).toContain(".pi/rules/api-rule.md");

    // Project goal lives directly in AGENTS.md and NOT in .agents-env.yaml
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain("## 项目目标\n\n订单网关 API");
    expect(readFileSync(join(cwd, ".agents-env.yaml"), "utf8")).not.toContain("订单网关 API");

    // Verify memory-workflow skill contains real executable Basic Memory CLI commands
    const memSkill = readFileSync(join(cwd, ".pi/skills/memory-workflow/SKILL.md"), "utf8");
    expect(memSkill).toContain('tool search "<关键词>" --project "team-shared" --local --json');

    // Step 2: Bind another read-only store (platform-arch) + remove api-rule.
    // Because memory-workflow was NOT manually modified, it must upgrade silently with ZERO false conflicts!
    const selectSpy = vi.fn(async () => undefined);
    const upgradeUi: UIHandler = {
      hasUI: true,
      input: vi.fn(async () => undefined),
      select: selectSpy,
      confirm: vi.fn(async () => false),
      notify: vi.fn(),
    };

    const upgraded = await runProjectEnv({
      cwd,
      userGoal: "再接入只读库 platform-arch 并移除旧规则 api-rule",
      adapter,
      ui: upgradeUi,
      completer: staticCompleter({
        operation_summary: "追加只读记忆库并移除 api-rule",
        project: { goal_action: "keep" },
        knowledge: { action: "keep", sources: [] },
        memory: { intent: "bind", read_only_stores: ["platform-arch"] },
        skills: { enable: [], disable: [], custom: [] },
        rules: { add_or_update: [], remove: ["api-rule"] },
        project_requirements: { action: "keep", items: [] },
      }),
    });

    // Zero false conflict prompts during clean template upgrade!
    expect(selectSpy).not.toHaveBeenCalled();
    expect(upgraded.conflicts).toEqual([]);
    expect(upgraded.updated).toContain(".pi/skills/memory-workflow/SKILL.md");
    expect(readFileSync(join(cwd, ".pi/skills/memory-workflow/SKILL.md"), "utf8")).toContain(
      '--project "platform-arch"',
    );

    // Rule removal actually deletes untouched template file and drops it from AGENTS.md
    expect(upgraded.removed).toContain(".pi/rules/api-rule.md");
    expect(existsSync(join(cwd, ".pi/rules/api-rule.md"))).toBe(false);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).not.toContain(".pi/rules/api-rule.md");

    // Step 3: Verify before_agent_start runtime hook surfaces active memory CLI bindings into Pi prompt sections
    let beforeStartHandler: ((event: any, ctx: any) => void) | undefined;
    projectEnvExtension({
      on(eventName, handler) {
        if (eventName === "before_agent_start") beforeStartHandler = handler;
      },
      registerCommand() {},
      sendMessage() {},
    });
    expect(beforeStartHandler).toBeDefined();

    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    beforeStartHandler!(event, { cwd });
    const runtimeSection = event.systemPromptOptions.sections["project_env"];
    expect(runtimeSection).toContain("read_only=[team-shared, platform-arch]");
    expect(runtimeSection).toContain("tool search");
  });

  it("11. subproject auto-detects parent relative path, inherits parent rules with child override, and stays idempotent", async () => {
    const monorepo = makeTempRepo("project-env-mono-");
    mkdirSync(join(monorepo, ".git"), { recursive: true });
    mkdirSync(join(monorepo, ".pi", "rules"), { recursive: true });
    writeFileSync(join(monorepo, "AGENTS.md"), "# Monorepo Root Guide\n", "utf8");
    writeFileSync(
      join(monorepo, ".agents-env.yaml"),
      serializeConfigYaml({
        schema_version: 1,
        project: { id: "mono-root-123456", name: "mono-root" },
        memory: { mode: "disabled", status: "disabled" },
      }),
      "utf8",
    );
    writeFileSync(
      join(monorepo, ".pi", "rules", "parent-security.md"),
      "# 父级安全规则\n\n- 触发条件：修改鉴权或加密模块\n\n禁止硬编码密钥。\n",
      "utf8",
    );
    writeFileSync(
      join(monorepo, ".pi", "rules", "shared-style.md"),
      "# 父级代码风格\n\n- 触发条件：新增源码文件\n\n遵循父级约定。\n",
      "utf8",
    );

    const childDir = join(monorepo, "apps", "order-svc");
    mkdirSync(childDir, { recursive: true });
    writeFileSync(join(childDir, "README.md"), "# Order Service\n", "utf8");

    const adapter = new FakeMemoryAdapter();
    const childPlan = {
      operation_summary: "初始化子项目 order-svc 的 AI 开发环境",
      project: {
        name: "order-svc",
        goal_action: "set",
        goal: "订单子服务",
        is_subproject: true,
      },
      knowledge: { action: "set", sources: [{ type: "repo_doc", path: "README.md" }] },
      memory: { intent: "unspecified" },
      skills: { enable: [], disable: [], custom: [] },
      rules: {
        add_or_update: [
          {
            id: "shared-style",
            title: "子项目代码风格覆盖",
            trigger: "修改 order-svc 源码",
            summary: "子项目覆盖父级风格",
            guidelines: ["优先使用子项目 ESLint 配置"],
          },
        ],
        remove: [],
      },
      project_requirements: { action: "set", items: [] },
    };

    const first = await runProjectEnv({
      cwd: childDir,
      userGoal: "这是 monorepo 下的子目录，为 order-svc 建立开发环境",
      adapter,
      completer: staticCompleter(childPlan),
    });

    // Relative path recorded in .agents-env.yaml
    expect(first.config.project.parent).toBe("../..");
    // Conservative memory policy preserved (disabled)
    expect(first.config.memory?.mode).toBe("disabled");

    // AGENTS.md writes lean ## 父项目关系 without repeating Pi's native parent AGENTS.md loading
    const agents = readFileSync(join(childDir, "AGENTS.md"), "utf8");
    expect(agents).toContain("## 父项目关系");
    expect(agents).toContain("`../..`");
    expect(agents).toContain("`../../.agents-env.yaml`");
    expect(agents).toContain("`../../.pi/rules/`");
    expect(agents).not.toContain("../../AGENTS.md");

    // Runtime hook resolves parent .pi/rules to relative paths from childDir, with child overriding shared-style
    const runtimeSection = buildRuntimePromptSection(childDir);
    expect(runtimeSection).toBeDefined();
    expect(runtimeSection).toContain("`../../.pi/rules/parent-security.md` (inherited from parent project)");
    expect(runtimeSection).toContain("`.pi/rules/shared-style.md`");
    expect(runtimeSection).not.toContain("../../.pi/rules/shared-style.md");

    // Repeat run with same goal stays strictly zero-change
    const second = await runProjectEnv({
      cwd: childDir,
      userGoal: "这是 monorepo 下的子目录，为 order-svc 建立开发环境",
      adapter,
      completer: staticCompleter({
        operation_summary: "保持子项目配置现状",
        project: { goal_action: "keep", is_subproject: true },
        knowledge: { action: "keep", sources: [] },
        memory: { intent: "unspecified" },
        skills: { enable: [], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "keep", items: [] },
      }),
    });
    expect(second.hasFileChanges).toBe(false);
    expect(second.config.project.parent).toBe("../..");
  });

  it("12. subproject falls back to parent: auto and upward search guidance when no ancestor project exists", async () => {
    const isolatedDir = makeTempRepo("project-env-orphan-sub-");
    const adapter = new FakeMemoryAdapter();

    const report = await runProjectEnv({
      cwd: isolatedDir,
      userGoal: "这是一个子目录，初始化开发环境",
      adapter,
      completer: staticCompleter({
        operation_summary: "初始化子目录开发环境",
        project: { name: "orphan-sub", goal_action: "set", goal: "子模块", is_subproject: true },
        knowledge: { action: "set", sources: [] },
        memory: { intent: "unspecified" },
        skills: { enable: [], disable: [], custom: [] },
        rules: { add_or_update: [], remove: [] },
        project_requirements: { action: "set", items: [] },
      }),
    });

    expect(report.config.project.parent).toBe("auto");
    expect(report.warnings.some((w) => w.includes("parent: auto"))).toBe(true);
    const agents = readFileSync(join(isolatedDir, "AGENTS.md"), "utf8");
    expect(agents).toContain("## 父项目关系");
    expect(agents).toContain("逐级向上查找父项目根目录");
  });
});
