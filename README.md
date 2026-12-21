# pi-project-env

为 [Pi Coding Agent](https://github.com/earendil-works/pi) 提供斜杠命令 `/project-env` 及运行时环境桥接，用于通过自然语言在任意项目仓库中初始化、更新并持续生效 AI 开发环境。

## 功能特性

- **单命令支持初始化与增量更新**：首次运行按目标初始化；后续运行结合现有配置只修改本次目标涉及的部分。
- **Pi 运行时主动生效（`before_agent_start` 钩子）**：当存在已就绪记忆库或 `.pi/rules/*.md` 规则时，扩展会在下一轮对话启动前自动将活跃记忆库 CLI 绑定与规则触发路由注入 `systemPromptOptions.sections.project_env`（`ctx.reload()` 刷新静态资源，`before_agent_start` 在下次 agent run 开始前注入运行时段）。
- **真实模型规划 + 插件代码确定性执行**：通过 Pi 1.7.0 `ctx.modelRegistry.complete()` 走真实模型调用生成结构化变更方案，再由插件代码完成 Schema 校验、YAML 字段保留合并、标记区合并、记忆库调用、冲突检测、安全清理与报告。
- **区分「项目目标」与「本次操作」**：项目目标以 `AGENTS.md` 中的 `## 项目目标` 为唯一事实源（人和模型一眼可见，不在 `.agents-env.yaml` 重复存储）；更新请求不会误改写既有项目目标；首次初始化优先从 `README` / 项目清单提取，无依据允许留空。
- **克制、零样板的项目产物**：
  - `AGENTS.md`（保留人工内容，仅更新 `<!-- project-env:begin -->` ~ `<!-- project-env:end -->` 显式标记区；直接承载项目目标、专属要求、知识/记忆来源与规则入口，不重复 Pi `<available_skills>` 已加载的 Skill 列表）
  - `.agents-env.yaml`（纯机器结构化配置：`schema_version`、`project.{id, name}`、`knowledge`、`memory`，保留无关与未知字段）
  - `.pi/skills/<skill-name>/SKILL.md`（默认允许为空，不强塞泛化样板 Skill；仅在记忆库就绪时自动生成绑定真实 Basic Memory 命令的 `memory-workflow`，或按用户明确要求生成项目专属流程 Skill；带内联短签名标记以零误报区分正常升级与人工修改冲突，停用/禁用记忆库时自动清理未改动文件）
  - `.pi/rules/<rule-name>.md`（在 `AGENTS.md` 与运行时上下文中以「触发条件 + 存在路径」索引，支持 `rules.remove` 安全移除）
- **子目录 / 子项目支持**：在 monorepo 或嵌套子目录中声明为子项目时，自动向上探测最近父项目并写入相对路径 `project.parent`（未探测到则写 `auto` 并在 `AGENTS.md` 写入逐级向上查找指引）；`AGENTS.md` 仅输出精简的 `## 父项目关系`（不重复 Pi 原生已自动加载的上级 `AGENTS.md`），同时 `before_agent_start` 会把父项目 `.pi/rules/*.md` 换算为相对当前子目录的可读路径合并注入（同名规则子覆盖父）。
- **旁路 Skill/Rule 自动洞察与人工逐个拍板（零主线上下文污染）**：
  - 仅在已执行过 `/project-env` 初始化（存在 `.agents-env.yaml`）的项目中生效，未初始化项目完全静默；
  - 每次回复结束后（`agent_settled`）通过零成本预筛 + 独立旁路模型判断是否值得新增/更新 Skill 或 Rule；有高价值沉淀时通过 `pi.appendEntry` + `pi.registerEntryRenderer` 在回复下方插入紧凑建议卡片（含更新方案与验证方案）并在编辑框上方显示待办提示条，**0 token 进入主线 LLM 上下文**；
  - 支持 `/project-env auto off` / `auto on` / `status` / `apply` / `dismiss` 随时开关与处理；
  - 所有经 `/project-env` 的 Skill / Rule 新增与修改均实行**逐个确认拍板**（展示原因、完整内容或 unified diff、验证方案），落盘前与落盘后均通过真实 YAML 解析器校验，自动 `ctx.reload()`；同时通过应用层 `tool_call` 审批拦截直接文件写工具（带 `path`）与显式引用 `.pi/skills/`、`.pi/rules/` 的非只读 `bash` 命令（**非 OS 级权限隔离**，不能阻止路径混淆的 Shell 脚本、外部脚本或未带 `path` 的锚点编辑绕过）。
- **记忆库五分支管理（真实 Basic Memory 1.1+ 适配）**：明确禁用（不删后端数据）、绑定已有写库与多个只读依赖库、按稳定 `project.id` 创建并幂等复用、默认策略（`disabled` / `create_project`，默认 `disabled`）、后端不可用降级与失败/中断重试恢复。
- **重复运行零变更**：同一目标、同一仓库状态连续执行两次，第二次报告零变更且不重写文件。
## 安装

要求：Pi Coding Agent `1.7.0+`、Node.js `20+`。

### 方式一：从 GitHub 安装

```bash
pi install git:github.com/yczheng-hit/pi-project-env
```

### 方式二：从本地路径安装

```bash
git clone https://github.com/yczheng-hit/pi-project-env.git
cd pi-project-env
npm install
pi install "$(pwd)"
```

安装后运行 `pi list` 确认扩展已生效，之后在任意仓库打开 `pi` 即可使用 `/project-env`。

## 试用命令（可直接复制到 Pi）

1. **初始化开发环境（仅用仓库文档，禁用记忆库）**：

```text
/project-env 为这个 Python CLI 建立开发环境，优先使用仓库文档，暂时不用记忆库
```

2. **增量更新（保留现有配置与项目目标，新增规则）**：

```text
/project-env 保留现有配置，增加一条公共 API 兼容性规则
```

> 直接输入 `/project-env`（不带参数）时，插件会询问：「你希望为这个项目创建或更新什么样的 AI 开发环境？」

## 配置说明

### 默认记忆库策略

用户未提及记忆库且首次初始化时，遵循默认策略（支持 `disabled` 和 `create_project`，默认 `disabled`）：

- 环境变量覆盖：
  ```bash
  export PI_PROJECT_ENV_DEFAULT_MEMORY_POLICY=create_project
  ```
- 或在 `~/.pi/agent/project-env.json` 中配置：
  ```json
  {
    "defaultMemoryPolicy": "create_project"
  }
  ```

### Basic Memory 适配器

首个适配器为 `BasicMemoryAdapter`，已针对 **Basic Memory 1.1.0** 实测协议实现：

- 列表查询：`basic-memory project list --local --json`（解析 `projects[].name` 与展开 `~` 的 `local_path`）
- 项目创建：`basic-memory project add <name> <path> --local --no-wait`（并在库目录写入 `.project-env-owner.json` 以便按 `project.id` 幂等识别）
- 可选环境变量：
  - `PI_PROJECT_ENV_BASIC_MEMORY_BIN`（默认 `basic-memory`，也支持多参数命令如 `uvx --from basic-memory basic-memory`）
  - `PI_PROJECT_ENV_BASIC_MEMORY_DIR`（默认 `~/basic-memory`）
- 后端不可用时不阻塞其余环境创建，会在 `.agents-env.yaml` 中保留 `memory.mode`、`memory.status: failed` 与建议库名供后续重试。

## 测试与验证范围

运行自动化测试与类型检查：

```bash
npm run typecheck
npm test
```

### 验证边界说明

| 验证维度 | 方式 | 覆盖内容 |
|---|---|---|
| 真实 Pi 入口 + 真实模型 + 真实 Basic Memory 1.1.0 后端 | `pi install` + 隔离 `HOME` 下运行真实 `/project-env` 与真实 `basic-memory` CLI | 真实建项目库 + 绑定真实只读共享库 `team-shared`、生成可执行 `memory-workflow` Skill、重复运行同一目标严格零变更（SHA-256 一致）、切换禁用记忆库后自动清理 `.pi/skills/memory-workflow/SKILL.md` 且保留真实后端库数据 |
| 真实 Basic Memory 1.1.0 后端集成测试 | `test/basic-memory-real.test.ts`（隔离 `HOME` 调用真实 `basic-memory` 1.1.0） | 真实健康检查、建库、JSON 列库与归属识别、本地配置中断删除后按 `project.id` 复用恢复、禁用不删后端 |
| 单元测试 & 故障/冲突场景测试 | `test/unit.test.ts` + `test/integration.test.ts`（`FakeMemoryAdapter` 替身） | 空仓库无记忆库、默认 `create_project` 创建与归属不明同名冲突交互选择、缺失库报错不建库、后端不可用降级与失败重试、已有 `AGENTS.md` 与未知 YAML 字段保留、更新不改写 `project.goal`、纯净模板升级零误报冲突、人工修改冲突 diff 展示与选择、`rules.remove` 真实删除、`before_agent_start` 运行时上下文注入 |

## 仓库结构

```text
├── extensions/project-env.ts       # Pi 1.7.0 扩展入口（/project-env、before_agent_start、UI、ctx.reload）
├── src/
│   ├── types.ts                    # 配置、变更方案与报告类型
│   ├── config.ts                   # 稳定 project.id、默认策略、YAML 读写与未知字段合并
│   ├── scanner.ts                  # 仓库扫描器
│   ├── planner.ts                  # LLM 结构化规划器与安全校验
│   ├── templates.ts                # 内置模板（含内联签名、真实 Basic Memory CLI 命令）
│   ├── files.ts                    # AGENTS.md 标记区合并、零误报冲突检测、安全清理
│   ├── runtime.ts                  # before_agent_start 运行时上下文构建器
│   ├── runner.ts                   # 端到端编排与报告格式化
│   └── memory/
│       ├── adapter.ts              # MemoryAdapter 接口 + BasicMemoryAdapter (v1.1+)
│       ├── resolver.ts             # 记忆库五分支决策与 project.id 幂等复用
│       └── fake-adapter.ts         # 可测试替身适配器
└── test/
    ├── unit.test.ts
    ├── integration.test.ts
    └── basic-memory-real.test.ts   # 真实 Basic Memory 1.1.0 后端 E2E 测试
```

## License

MIT + NO CLAUDE License (`MITNC-1.0`, `LicenseRef-MITNC-1.0`). See [LICENSE](LICENSE).
