# @shuind/dsh-codex-connect

给 DeepSeek Harness（DSH）用的 ChatGPT OAuth / Codex 模型提供方插件：免 API Key 使用 ChatGPT 订阅接入 `openai-codex` 模型，支持多账号切换（含多个 Team 账号）、实时配额查看、会话速度切换，以及按需开启的联网搜索、GPT Image 2.6 生图/改图与 Codex 原生上下文压缩。

本仓库是 `dsh-codex-connect` 的精简重构分支，独立于上游，与 [@shuind/dsh-codex-harness](https://github.com/shuind/dsh-codex-harness) 一起维护。移除了独立代理与已废弃实验模块，重构了设置页，并按 `shared / platform / features / client` 分层维护。

> **互斥说明**：本包与原版 `dsh-codex-connect` 注册同一个 `openai-codex` 模型提供方（`id: llm-openai-codex`），**不能同时安装**。

当前版本 `0.2.15` 适配 **DeepSeek Harness `0.3.0-rc.1`–`0.3.0-rc.5`**（`engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.5`，已在 `0.3.0-rc.5` 上完整验证）。

## 安装

### 从插件市场 / npm 安装

在 DSH 的 **插件 → 添加插件** 中输入 `@shuind/dsh-codex-connect`（或在插件市场直接安装），安装后按提示重启 DSH 即可。

也可以在 Web profile 下通过 CLI 安装：

```sh
dsh plugin --profile web add @shuind/dsh-codex-connect
```

> **从原版 `dsh-codex-connect` 迁移**：若此前安装过无 scope 的 `dsh-codex-connect` 并保存过设置，卸载时 DSH 不会自动清理 profile 的 `cordis.patch.yml`。换装本包后如出现「此 dsh profile 无法使用插件设置」，请打开对应 profile 的 `cordis.patch.yml`，将 `id: llm-openai-codex` 下的 `name: dsh-codex-connect` 改为 `name: "@shuind/dsh-codex-connect"`（或删除该旧条目）后重启 DSH。

### 授权登录

1. 打开 **设置 → 模型 → Openai-Codex → 授权**（或 **设置 → Codex Connect**），在浏览器中完成 ChatGPT 登录。通过 SSH 或 iframe 使用时，如果登录页没有自动打开，点击 **复制登录链接**，在本机浏览器中打开。若自动复制失败，可从出现的文本框手动复制。
2. 登录后若浏览器无法连接 `localhost`，请复制地址栏中的完整回调 URL，回到 DSH 点击 **使用回调 URL 完成授权** 并粘贴提交。回调 URL 包含临时凭据，请勿分享。也可以在主机终端运行 `dsh-codex-connect login`。
3. OAuth 凭据独立保存在 `$DSH_HOME/.openai-codex-auth.json`，不会读写 `~/.codex/auth.json`；安装插件不会改动原有默认模型或搜索路由。

## 界面预览

| 模型列表 | 功能设置 |
| --- | --- |
| ![模型列表](assets/screenshot-models.png) | ![功能设置](assets/screenshot-settings.png) |

## 功能概览

- **原生 Responses V2 WebSocket 长连接与自动系统代理（零 `pi-ai` 依赖）**：
  - 使用自研原生 Codex `LlmAdapter` 彻底移除 `@earendil-works/pi-ai` 与 `@deepseek-ai/dsh-llm-pi-ai` 运行时依赖，安装体积与传递依赖大幅精简。
  - 默认 `transport: auto` 启用会话级 WebSocket 持久连接复用与 `previous_response_id` 增量续传，显著降低多轮首字延迟；连接受阻时自动回退 HTTP SSE（亦可在配置中显式指定 `websocket` / `sse`），并在插件卸载或 Headless 结束后即时释放连接无挂起。
  - Vibe Memory 的实时监督者可通过 `openaiCodexForkCache.attach(observer, parent)` 显式复用主会话的 `session-id`、`thread-id` 和 `prompt_cache_key`，便于命中相同前缀的缓存。仅接受已继承日志、父子关系匹配且双方在线的分叉。请求追踪、WebSocket 连接、增量续传和 SSE 回退仍按子会话隔离，释放分叉时一并清理。实际命中由服务端决定。
  - 自动遵循环境变量与系统代理（Windows 注册表 / macOS `scutil`），不开 TUN 也可直接完成 OAuth 登录、WebSocket 与全部 HTTP 请求（直连 / TUN 环境自动零开销跳过，本机回环始终直连）。
- **多账号与实时配额**：
  - 支持保存最多 16 个 ChatGPT 账号并手动切换当前账号；账号变更只作用于后续新请求，不影响进行中的回合。
  - 在设置页与输入框右侧实时展示 `5h` / `7d` 额度窗口及重置时间。
- **模型列表与本地上下文预算**：
  - 内置最新 Codex 模型目录（含 `gpt-6.3-astra`、`gpt-6.2-astra`、`gpt-6.2-sol`、`gpt-6.1-sol` 等；`gpt-6.3-astra` 支持 `Persistent` 持久推理档位与上传音频直喂 `wav/mp3/m4a/webm/ogg`），按能力由强到弱排列，分为「已启用 / 未启用」两组，可随时控制模型选择器可见性。
  - 支持按单个模型调整客户端上下文预算（隐藏模型仍保留其配置）。
- **会话速度切换（Standard / Fast）**：
  - 输入框右侧闪电按钮单击即可直接开关当前 Codex 对话的 Fast Mode，并自动持久化保持到新对话、未单独改过的对话与重启之后（子代理仍在设置页独立控制）。
- **按需开启的可选能力（默认全部关闭）**：
  - **Codex 联网搜索（`enableSearch`）**：开启后临时接管当前配置的全局联网搜索，其他模型也可直接调用；停用后自动恢复原路由。内置可折叠的 BrowseComp / FACTS Search V2 准确率参考与一键选用。
  - **GPT Image 图片生成与编辑（`enableImageGeneration`）**：注册生图与修图工具，任何支持工具调用的模型（包括 DeepSeek）都可直接调用，无需切换聊天模型；实测 Codex 订阅端统一路由至 `GPT-Image-2.6 Sunburst`（默认发送与官方 Codex 一致的 `gpt-image-2`，并保留可选的自定义 `imageModelHint` 输入框）。
  - **Codex 原生上下文压缩（`enableNativeCompaction`）**：使用 OpenAI 服务端原生压缩替代默认文本摘要（仅对 Codex 订阅会话生效，失败自动回退）。装有 `dsh-codex-harness` 时随其「运行偏好 → 优先使用远程压缩」自动同步，无需单独管理。
- **静默更新提醒与 CLI 工具**：
  - 优先查询 npm（`@shuind/dsh-codex-connect`），查不到时回退 GitHub Releases；同时校验目标版本 `engines.dsh` 是否适配当前 DSH，仅在设置页内联提示，不在主窗口弹出浮层。
  - 提供独立 CLI：`dsh-codex-connect <doctor|login|logout|status|trust-origin|trusted-origins|untrust-origin>`。

## 与 dsh-codex-harness 配合

本插件保持独立插件形态，与 [@shuind/dsh-codex-harness](https://github.com/shuind/dsh-codex-harness) 一起维护并直接联动：

- `dsh-codex-harness` 会自动识别 `openai-codex` 提供方，将模型目录、逐模型上下文上限、`Fast` 档位、联网搜索和原生压缩交由本插件处理。
- 在 `dsh-codex-harness` 的「运行偏好 → 优先使用远程压缩」中切换开关时，会自动同步更新本插件的原生压缩设置；手动压缩支持 `/compact remote` 与 `/compact local`。
- 输入框右下角的上下文容量按钮与 `dsh-codex-connect` 的逐模型预算设置直接联动。

## 更多说明

- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 安装、升级与离线部署：[INSTALL.md](INSTALL.md)
- 配置项、远程授权与故障排查：[docs/reference.zh.md](docs/reference.zh.md) / [docs/reference.md](docs/reference.md)
- 架构与边界设计：[docs/design.zh.md](docs/design.zh.md) / [docs/design.md](docs/design.md)
- 版本兼容与迁移：[MIGRATION.md](MIGRATION.md) · [VERSIONING.md](VERSIONING.md)

## License

Apache-2.0。保留上游原作者版权声明，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
