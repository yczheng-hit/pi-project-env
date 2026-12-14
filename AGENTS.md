# AGENTS.md

<!-- project-env:begin -->

## 项目目标

为 Pi Coding Agent 提供斜杠命令 /project-env，用于初始化和更新项目 AI 开发环境，维护 AGENTS.md 及 .pi 目录下的 skills 与 rules。

## 环境使用说明

### 项目配置与知识来源

- 项目配置入口：`.agents-env.yaml`（包含项目标识及知识/记忆配置）。
- 已登记知识来源：
  - `README.md` — 项目说明与功能特性文档

### 项目规则（触发条件 + 文件路径）

- 当 修改 extensions/ 或 src/ 中的交互确认、diff 展示或预览通知逻辑 时，阅读 `.pi/rules/pi-extension-ui-preview.md`

<!-- project-env:end -->
