# pi-project-env

为 [Pi Coding Agent](https://github.com/earendil-works/pi) 提供斜杠命令 `/project-env`，用于通过自然语言在任意项目仓库中初始化或增量更新 AI 开发环境。

## 功能特性

- **单命令支持初始化与增量更新**：首次运行按目标初始化；后续运行结合现有配置只修改本次目标涉及的部分。
- **真实模型规划 + 插件代码确定性执行**：通过 Pi 1.7.0 `ctx.modelRegistry.complete()` 走真实模型调用生成结构化变更方案，再由插件代码完成 Schema 校验、YAML 字段保留合并、标记区合并、记忆库调用、冲突检测与报告。
- **区分「项目目标」与「本次操作」**：更新请求不会误改写既有 `project.goal`；首次初始化优先从 `README` / 项目清单提取目标，无依据允许留空。
- **可维护的项目产物**：
  - `AGENTS.md`（保留人工内容，仅更新 `<!-- project-env:begin -->` ~ `<!-- project-env:end -->` 显式标记区）
  - `.agents-env.yaml`（单一事实源，保留无关配置与未知字段）
  - `.pi/skills/<skill-name>/SKILL.md`（内置模板随插件分发，空仓库可启动，项目自建文件直接跳过保留）
  - `.pi/rules/<rule-name>.md`（在 `AGENTS.md` 中以「触发条件 + 存在路径」索引）
- **记忆库五分支管理**：明确禁用、绑定已有写库与多个只读依赖库、按稳定 `project.id` 创建并幂等复用、默认策略（`disabled` / `create_project`，默认 `disabled`）、后端不可用降级与失败/中断重试恢复。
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

首个适配器为 `BasicMemoryAdapter`（对接 `basic-memory` CLI 的 `project list` / `project add`）：

- 可选环境变量：
  - `PI_PROJECT_ENV_BASIC_MEMORY_BIN`（默认 `basic-memory`）
  - `PI_PROJECT_ENV_BASIC_MEMORY_DIR`（默认 `~/basic-memory`）
- 当本机未安装或后端不可用时，插件不会阻塞其余环境创建，会在 `.agents-env.yaml` 中保留 `memory.mode`、`memory.status: failed` 与建议库名供后续重试；重试时按 `project.id` 查询归属并复用，避免重复建库。

## 测试与验证范围

运行自动化测试与类型检查：

```bash
npm run typecheck
npm test
```

### 验证边界说明

| 验证维度 | 方式 | 覆盖内容 |
|---|---|---|
| 真实 Pi 入口 & 真实模型调用 | `pi install` + 在新仓库运行真实 `/project-env` | 首次初始化、重复运行同一目标严格零变更（SHA-256 一致）、增量新增规则且保留 `project.goal` |
| 记忆库适配器（真实环境） | `BasicMemoryAdapter` 探测本机 CLI | 本机未安装 `basic-memory`，已验证 `UNAVAILABLE` 降级与失败路径 |
| 记忆库五分支 & 故障/冲突场景 | `FakeMemoryAdapter`（测试替身）+ Vitest 自动化套件 | 空仓库无记忆库、默认创建并复用、归属不明同名冲突交互选择、绑定 1 写库 + 多只读库、不存在库报错不建库、明确禁用不删后端、后端失败降级与本地中断后按 `project.id` 重试不重复建库、人工修改冲突 diff、YAML 未知字段保留、重复运行零变更 |

## 开发与仓库结构

```text
├── extensions/project-env.ts   # Pi 1.7.0 扩展入口（/project-env、UI、报告、ctx.reload）
├── src/
│   ├── types.ts                # 配置、变更方案与报告类型
│   ├── config.ts               # 稳定 project.id、默认策略、YAML 读写与未知字段合并
│   ├── scanner.ts              # 仓库扫描器
│   ├── planner.ts              # LLM 结构化规划器与安全校验
│   ├── templates.ts            # 内置模板（AGENTS 标记区、条件化 Skills、Rules）
│   ├── files.ts                # AGENTS.md 标记区合并、冲突行 diff 与写入保护
│   ├── runner.ts               # 端到端编排与报告格式化
│   └── memory/
│       ├── adapter.ts          # MemoryAdapter 接口 + BasicMemoryAdapter
│       ├── resolver.ts         # 记忆库五分支决策与 project.id 幂等复用
│       └── fake-adapter.ts     # 可测试替身适配器
└── test/
    ├── unit.test.ts
    └── integration.test.ts
```

## License

MIT
