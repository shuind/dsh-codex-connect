# Changelog

## 0.2.17 (2026-12-30)

- 适配 DeepSeek Harness `0.4.0-rc.2`，保留 `0.4.0-rc.1` 支持。插件安装和更新提示使用相同的宿主版本范围。

## 0.2.16 (2026-12-28)

- 适配 DeepSeek Harness `0.4.0-rc.1`，同步更新 Cordis、Schemastery 和依赖锁文件。
- 使用新版 `connection:authentication` 和 `remote:session` 服务。账号和原图接口只接受宿主验证通过的所有者请求。
- DSH `0.3.0-rc.1`–`0.3.0-rc.5` 仍可使用 `0.2.15`。

## 0.2.15 (2026-12-26)

- **Vibe Memory 监督者缓存复用**：已继承主会话日志的实时监督者可通过 `openaiCodexForkCache` 沿用主会话的远端会话标识和缓存键，减少重复处理相同前缀的开销。WebSocket 与 HTTP SSE 均支持，实际命中由服务端决定。
- 监督者独立保留连接、请求追踪、增量续传与 SSE 回退状态，分叉释放时清理。普通子代理、盲测及后台维护不自动参与。

## 0.2.14 (2026-12-24)

- **适配 DeepSeek Harness `0.3.0-rc.5`（兼容 `0.3.0-rc.1`–`0.3.0-rc.5`）**：
  - 将宿主兼容范围扩展为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.5`，全部 `@deepseek-ai/dsh-*` 开发依赖与锁文件升级至 `0.3.0-rc.5`，`@deepseek-ai/schemastery` 对齐 `~3.20.1`，同步更新文档与范围单测。
- **支持复制登录链接**（感谢 @jasonbu 的 [PR #1](https://github.com/shuind/dsh-codex-connect/pull/1)）：通过 SSH 或 iframe 使用时，即使弹窗被拦截或跳转失败，也能复制链接到本机浏览器登录。剪贴板不可用时可手动复制。

## 0.2.13 (2026-12-22)

- **输入框 Fast Mode 单击直切并自动全局保持**：
  - 将输入框右侧闪电按钮由两项下拉菜单简化为单击直接切换 Fast / 标准。
  - 主对话切换后自动通过 DSH 设置持久化至 `enableNewSessionFastMode`（清空旧 `newSessionSpeedMode`），当前对话、新对话、其他未手动改过的对话以及重启 DSH 后都会自动保持上次选择；子代理对话仍由设置页的「新子代理对话默认使用 Fast Mode」独立控制，互不干扰。
  - 从设置页移除冗余的「新对话默认使用 Fast Mode」开关及其角标计数，避免与输入框状态冲突。
- **`gpt-6.3-astra` 上传音频直喂支持**：
  - 路由至 `gpt-6.3-astra` 时自动识别 DSH 上传的音频附件（`wav`、`mp3`、`m4a`、`webm`、`ogg`，校验附件存储路径、容器魔数与 50 MiB 上限），以原生 `input_audio` 直接发送给模型；非音频模型与无效文件自动静默降级为原文件句柄，无新增设置项或 UI。
- **补齐 `LlmAdapter.imageRequestPricing` 图片 token 计价**：
  - 为原生 Codex 适配器实现同步图片视觉 token 与句柄文本计价，让 DSH 在带图对话下的上下文占用百分比与自动压缩触发更准确。

## 0.2.12 (2026-12-18)

- **适配 DeepSeek Harness `0.3.0-rc.3` / `0.3.0-rc.4`（兼容 `0.3.0-rc.1`–`0.3.0-rc.4`）**：
  - 将宿主兼容范围扩展为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.4`，全部 `@deepseek-ai/dsh-*` 开发依赖与锁文件升级至 `0.3.0-rc.4`，`@deepseek-ai/cordis` 对齐 `4.2.1`、`@deepseek-ai/cordis-plugin-include` / `cordis-plugin-loader` 对齐 `1.2.1`，同步更新文档与范围单测。
- **修复动态激活工具（`additional_tools`）报 `Missing required parameter: 'input[0].role'`**：
  - 在 `buildCodexWirePayload` 构造初始与增量 `type: 'additional_tools'` 输入项时补齐必填字段 `role: 'developer'`，并补充回归测试。
- **更新提示条展示适配的 DSH 版本范围**：
  - 设置页内联更新提示在兼容新版本或无法识别本机 DSH 版本时也会展示格式化后的 `engines.dsh`（如 `0.3.0-rc.1–0.3.0-rc.4`），不再仅在不兼容时显示。
- **设置页与 WebSocket 连接池加固**：
  - 在设置页「能力」页签补充默认推理强度与新会话 / 子代理默认 Fast 模式开关。
  - 账户登录、切换或退出时通过 `retireConnections()` 立即关闭空闲连接并在释放时淘汰在途 WebSocket，同时改用 `accountKey` 隔离连接池与续传清理，避免失败或未完成流残留复用。

## 0.2.11 (2026-12-14)

- **适配 DeepSeek Harness `0.3.0-rc.2`（同时兼容 `0.3.0-rc.1`）**：
  - 将宿主兼容范围扩展为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.2`，全部 `@deepseek-ai/dsh-*` 开发依赖与锁文件升级至 `0.3.0-rc.2`，同步文档并补充 `0.3.0-rc.1`/`rc.2` 范围单测。

## 0.2.10 (2026-12-13)

- **包含 `0.2.9`（未发布到 npm）的 DSH `0.3.0-rc.1` HTTP 鉴权修复（补齐 `connection.authentication` 注入，解决账户状态与「重新登录」报 `503 DSH_CONNECTION_UNAVAILABLE`）**。
- **修复 React 19 下设置页保存后立即编辑被旧 `useEffect` 覆盖的时序竞态**：
  - 将 [OpenAICodexConfiguration.tsx](src/client/settings/OpenAICodexConfiguration.tsx) 改为显式暂存态（未修改时直接同步 `useSyncExternalStore` 快照，切 `scope` 同步重置），移除滞后的被动 `useEffect` 快照回写，并补充基于 `MutationObserver` 的回归测试。

## 0.2.9 (2026-12-13, unpublished)

- **修复 DSH `0.3.0-rc.1` 下账户状态读取与「重新登录」报 `DSH_CONNECTION_UNAVAILABLE` 的问题**：
  - 在宿主路由注册注入中补齐 Cordis `4.2.0` 子服务 `connection.authentication`（`ctx.inject(['webServer', 'connection', 'connection.authentication'], ...)`），解决调用 `HostConnectionService.admit()` 时因缺少子服务声明抛出 `cannot get property "connection.authentication" without inject` 导致的 503 鉴权失败，并补充真实 `WebServer + HostConnectionService` 环回回归测试。

## 0.2.8 (2026-12-13)

- **适配 DeepSeek Harness `0.3.0-rc.1`（Cordis `4.2.0` / Schemastery `3.20.0` / React `19.3.1`）**：
  - 将宿主兼容范围更新为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.1`（`engines.node: ^24.22.3 || >=26.13.1`），升级 `@deepseek-ai/dsh-*` 依赖并移除已下线的 `dsh-client-ui-settings-plugins` 与 `dsh-tool-executor-ptc`。
  - 适配 `HostConnectionHandle.admit()`（替代 `requestRejection`）、`ImageRequestTarget`（`maxImageBytes` / `imageTargetBytes`）、DSH `0.3.0` 新上下文压缩指令前缀（`You are performing a CONTEXT CHECKPOINT COMPACTION.`，同时兼容旧前缀），以及 `settings.section` 槽位与 `@deepseek-ai/dsh-client-ui-primitives/client` 动态客户端导入规范。

## 0.2.7 (2026-12-12)

- **自动跟随操作系统系统代理（免开 TUN、覆盖 HTTP / WebSocket / OAuth）**：
  - 新增 `system-proxy` 探测与匹配层：优先读取 `HTTPS_PROXY / HTTP_PROXY / ALL_PROXY` 环境变量，未配置或仅为不支持的 `socks5://` 时自动读取 Windows 注册表（`Internet Settings`）与 macOS `scutil --proxy` 系统代理（支持单端口、分协议 `http=...;https=...`、IPv6 与 `<local>` / 通配符 / CIDR 绕过），15 秒短缓存无需重启生效，并强制绕过本机回环地址以保护 OAuth 回调与本地服务。
  - 新增基于 `AsyncLocalStorage` + `undici` `ProxyAgent` 的作用域隔离调度器，统一覆盖 OAuth 登录/刷新、原生 Responses WebSocket 与 SSE、原生上下文压缩、配额、联网搜索、GPT Image、更新检查与独立 CLI；无代理（直连或 TUN 模式）时零全局修改，且完整兼容 `dsh-codex-harness` 的 SSE `apply_patch` 改写。

## 0.2.6 (2026-12-12)

- **修复 SSE 模式下 `custom_tool_call`（`apply_patch`）被误判为空响应的问题**：
  - 在原生事件翻译器中完整支持 `custom_tool_call`、`response.custom_tool_call_input.delta` 与 `response.custom_tool_call_input.done`，将原始语法补丁流式封装为合法的 `{"input":"..."}` 参数并校验最终输入一致性。
- **长会话本地请求构建与增量续传性能优化**：
  - `computeCodexDeltaInput` 改用保序结构递归比较 `sameWireValue()` 判定前缀一致，不再在每轮 WebSocket 续传前对完整历史与图片执行 `JSON.stringify`。
  - `sanitizeSurrogates` 改用原生 `String.prototype.toWellFormed()`，消除长文本逐字符拼接开销。

## 0.2.5 (2026-12-12)

- **新增 `gpt-6.3-astra` 模型与 `Persistent` 持久推理档位**：
  - 在内置 Codex 模型目录与上下文上限溯源表加入 `gpt-6.3-astra`（默认上下文 `272K`、可调上限 `872K`、最大输出 `128K`），对齐上游 `openai/codex` `models.json`（`eddf6d54f2`），按能力由强到弱自动排在目录首位。
  - 仅为 `gpt-6.3-astra` 暴露 `low / medium / high / xhigh / max / persistent`（`Persistent`）推理档位；协议层按官方 Codex Responses 规范自动将 `persistent` 映射为 `reasoning.effort = "disabled"`（普通对话与原生上下文压缩均生效），旧模型显式指定 `persistent` 将在发送前返回 `UNSUPPORTED_REASONING_EFFORT`。

## 0.2.4 (2026-12-09)

- **自研原生 Codex Responses V2 WebSocket 适配器（零 `pi-ai` 运行时依赖）**：
  - 彻底移除 `@earendil-works/pi-ai` 与 `@deepseek-ai/dsh-llm-pi-ai` 运行时依赖，由本插件直接实现 DSH `LlmAdapter`、Responses V2 序列化、加密推理块回放（兼容旧版 `pi-ai` v2 会话记录）与原生上下文压缩。
  - 新增 `transport` 配置（默认 `auto`）：启用会话级持久 WebSocket 连接池与 `previous_response_id` 增量续传，显著降低多轮首字延迟；WebSocket 建连或传输受阻时自动回退 HTTP SSE（支持显式设为 `websocket` 或 `sse`），插件卸载或 Headless 结束时立即释放连接与定时器无挂起。

## 0.2.3 (2026-11-29)

- **移除主界面更新浮层**：
  - 移除挂在 `shell.overlay` 的右上角更新横幅，避免遮挡主窗口或与桌面端标题栏重叠；保留「设置」页内的版本状态与更新提示。

## 0.2.2 (2026-11-29)

- **CLI 登录后自动刷新认证状态**：
  - 在终端执行 `dsh-codex-connect login` 后自动刷新已打开页面的登录与账户状态，无需重启 DSH。
- **安装文档与发布流程加固**：
  - 更新 [INSTALL.md](INSTALL.md) 离线安装与升级指引，并加固 GitHub Actions 发布校验流程。

## 0.2.1 (2026-11-28)

- **GPT Image 生图路由与桌面端更新检测修复**：
  - 移除无效的 Flare / Sunburst 切换选项，默认发送与官方 Codex 一致的 `gpt-image-2`（实测订阅端统一路由至 `GPT-Image-2.6 Sunburst`），保留可选自定义 `imageModelHint` 输入框。
  - 修复 Electron 桌面端运行时下的 DSH 宿主版本检测与打包后插件根目录解析问题。
  - 补充插件市场截图与 `screenshots.json`，并配置 GitHub Actions OIDC npm 自动发布工作流。

## 0.2.0 (2026-11-25)

- **独立精简重构分支首发（适配 DSH `0.2.2-rc.1`–`0.2.2-rc.5`）**：
  - 独立为 `@shuind/dsh-codex-connect`，按 `shared / platform / features / client` 分层重构代码库并接入架构、源码与打包门禁。
  - 移除独立代理子系统、Ultrafast、preflight watchdog、旧版兼容矩阵、`view_image` 与独立配额工具；精简设置页 UI，新增按能力由强到弱排序的「已启用 / 未启用」模型分组与联网搜索准确率参考（BrowseComp / FACTS Search V2）。
  - 支持保存与切换多个 ChatGPT 账号（含多个 Team 账号）、实时 5h / 7d 额度展示、静默更新检查（仅针对适配当前 DSH 的新版本提示）以及改进从原版 `dsh-codex-connect` 迁移的提示。
