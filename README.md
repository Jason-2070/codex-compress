# codex-compress

`codex-compress` 是专为 **OpenAI Codex CLI / Codex Desktop** 接入第三方 `Responses API`（仅需 `/v1/responses`）中转站打造的**零运行时外部依赖**本地 HTTP/SSE 代理（基于 Node.js `>= 24` 原生特性构建）。

当单会话调用达到预设轮次阈值（默认 **90 轮**）或上游中转站返回 `{"code":"session_turn_limit_exceeded"}` 时，`codex-compress` 会在 **Codex 客户端完全无感知、不中断当前对话窗口** 的前提下，自动压缩历史上下文、轮换上游会话标识（`session-id` / `thread-id` / `prompt_cache_key`），并无缝续接新上游会话。

---

## 核心特性

- **纯 `/v1/responses` 驱动，高兼容性协议适配**
  - 全链路仅依赖 OpenAI `Responses API`（`/v1/responses`），**零 `/v1/chat/completions` 依赖**，完美适配仅开放 `/v1/responses` 的第三方中转站。
  - 原生支持 Codex v0.177+ 默认开启的 `Content-Encoding: zstd`（以及 `gzip` / `deflate` / `br`）请求体自动解压，转发上游前自动剥离压缩头与本地占位凭证。
  - 智能兼容 `/v1/models`（当上游中转站未开放 `/models` 返回 404 时自动生成兜底模型响应，保障客户端初始化顺畅）。
- **双重无感换新（主动阈值 + 被动异常透明重放）**
  - **主动换新（Proactive Rollover）**：单会话达到 `turnLimit`（默认 90 轮）时，在请求发出前自动完成历史压缩与上游 Session 轮换。
  - **被动拦截（Reactive Rollover + SSE Prologue Hold-Back）**：采用 SSE 前序缓冲机制，在收到上游首个有效输出事件（`response.output_item.added` / `response.completed`）前暂存响应头；一旦在 HTTP 报错或 SSE 前序流中捕获 `session_turn_limit_exceeded`，立即在**同一客户端 HTTP 连接**上自动压缩、轮换 Session 并透明重放请求，客户端不会看到任何报错或断流。
- **三层渐进式上下文压缩与严格协议不变量**
  - **Tier 1**：可选尝试上游原生 `POST /v1/responses/compact`（`enableRemoteCompact = true` 时启用）；
  - **Tier 2**：通过 `POST /v1/responses`（`stream: false, store: false` + 全新 `session-id`）生成结构化交接摘要（保留用户目标、已修改文件、关键决策、工具输出结论与待办项）；
  - **Tier 3**：本地确定性结构化裁剪（`structural_prune`）兜底，确保极端情况下依然高可用。
  - **协议不变量保障**：压缩切分点自动对齐安全对话边界，严格保持 `function_call` / `function_call_output`（及 `custom_tool_call`）的 `call_id` 成对完整性；自动丢弃已压缩区间的陈旧推理块，同时原样保留最近 `keepRecentTurns` 轮中的 `reasoning.encrypted_content`；支持连续多轮次（Epoch `0 -> 1 -> 2 ...`）锚点增量对齐，以及 Codex 客户端原生 `/compact` 历史缩水自愈重锚定。
- **内置 Web 控制面板与实时统计看板**
  - 零外部 CDN 依赖的中文可视化控制台（`http://127.0.0.1:8787/`）。
  - 支持上游中转站地址、API Key、目标模型（`upstreamModel`）、轮次阈值等运行参数**热更新免重启**（自动持久化至 `0600` 权限的 `settings.json`）。
  - 内置 **「获取可用模型」** 按钮：支持未保存表单直接探测中转站可用模型列表（兼容 OpenAI `data[].id` 与 `sub2api` / Codex 目录 `models[].slug` 等格式），一键筛选并点击填入。
  - 实时展示请求总数/并发数、有效轮次（含客户端重试自动去重）、自动压缩续接统计、Token 用量明细（Input / Cached / Output / Reasoning）、活跃会话轮次进度条（支持一键标记「下次请求压缩换新」/重置/删除）以及基于 SSE 的实时审计日志流。
- **Codex 配置一键接管与 100% 无痕还原**
  - 一键备份 `~/.codex/config.toml` 原始字节、文件权限（mode）与 SHA-256 校验值，自动写入 `codex_compress` Provider（默认采用 `experimental_bearer_token` 免环境变量方案，解决 macOS Codex Desktop `launchd` 环境不继承 Shell 环境变量的问题，并关闭 WebSocket 以确保 HTTP/SSE 代理拦截）。
  - 基于 Node 24 内置 `node:sqlite` 自动将 `~/.codex/state_5.sqlite` 中已有历史会话的 `threads.model_provider` 可逆对齐至 `codex_compress`，使历史会话恢复（Resume）时同样走本地代理。
  - 还原时严格校验备份 SHA-256，**逐字节恢复**原 `config.toml`（若接管前不存在则自动删除），并将所有历史会话及接管期间新建会话的 Provider 完整还原，清理全部备份元数据，真正做到零残留无痕还原。

---

## 快速开始

### 1. 环境要求

- **Node.js `>= 24.0.0`**（使用内置 `node:sqlite`、`zlib.zstdDecompressSync` 与原生 Fetch/Web Streams）

### 2. 安装与编译

```bash
npm install
npm run build
```

### 3. 启动代理并打开 Web 控制台

```bash
node dist/cli.js start --open
```

启动后终端将输出代理接口与控制台地址：

- **Proxy API URL**: `http://127.0.0.1:8787/v1`
- **Web Control Panel URL**: `http://127.0.0.1:8787/`

### 4. 配置中转站并一键接管 Codex

1. 在浏览器打开 `http://127.0.0.1:8787/`，在 **「运行参数与中转站热配置」** 中填写：
   - **上游中转站 Base URL**（例如 `https://your-relay.example.com/v1`）
   - **上游 API Key**（可选；填写后由代理服务端统一注入 Authorization，也可留空透传客户端密钥）
   - **请求模型名称**（可点击 **「获取可用模型」** 从中转站一键拉取点选，或手动输入模型名；留空则透传客户端请求的模型）
   - 点击 **「保存并立即生效」**。
2. 在顶部 **「Codex 配置一键接管与无痕还原」** 卡片中点击 **「一键备份并接管 Codex」**。
3. **完全退出并重启一次 Codex 客户端**（macOS Codex Desktop 请按 `Cmd + Q` 完全退出后重开；Codex CLI 重新启动新进程即可），使新的代理地址生效。

### 5. 随时一键无痕还原

当不再需要使用代理时，在 Web 控制台点击 **「无痕还原原配置」**，或执行命令行：

```bash
node dist/cli.js restore
```

还原后重启一次 Codex 客户端即可恢复原始直连状态。

---

## CLI 命令与选项速查表

可通过 `node dist/cli.js <command> [options]`（或全局链接后的 `codex-compress <command> [options]`）调用：

### 子命令

| 子命令 | 说明 |
| :--- | :--- |
| `start` | 启动本地 HTTP/SSE 压缩代理服务器与 Web 控制面板 |
| `enable` | 备份 `~/.codex/config.toml`（并对齐 `state_5.sqlite` 会话 Provider），写入 `codex_compress` 代理配置 |
| `restore` | 从备份无痕还原 `~/.codex/config.toml`（通过 SHA-256 校验）与 `state_5.sqlite`，并清理备份状态 |
| `status` | 查看当前 Codex 代理配置接管状态、备份时间、配置路径与已对齐历史会话数 |

### 命令行选项

| 选项 | 简写 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `--port <number>` | `-p` | `8787` | 本地代理与 Web 控制台监听端口 |
| `--host <host>` | - | `127.0.0.1` | 本地监听绑定地址 |
| `--upstream <url>` | - | `https://api.openai.com/v1` | 上游 `Responses API` 中转站 Base URL |
| `--model <model>` | `-m` | 未设置（透传） | 强制覆盖请求的目标模型名称（`enable` 时也会同步写入 `config.toml`） |
| `--turn-limit <number>` | - | `90` | 单会话触发主动压缩换新的轮次阈值 |
| `--keep-recent-turns <n>` | - | `6` | 压缩时原样完整保留的最近对话轮数 |
| `--backup-dir <path>` | - | `~/.codex-compress/backups` | `config.toml` 备份文件与清单存储目录 |
| `--codex-dir <path>` | - | `~/.codex` | Codex 配置目录路径（便于隔离环境或测试） |
| `--open` | - | `false` | 执行 `start` 启动成功后自动在系统默认浏览器打开 Web 控制台 |
| `--help` | `-h` | `false` | 显示命令行帮助信息 |

---

## 环境变量与配置优先级说明

执行 `start` 启动服务时，配置项按以下优先级从低到高依次覆盖：

```text
内置默认值  <  持久化配置 (~/.codex-compress/settings.json)  <  环境变量  <  CLI 命令行参数
```

> 说明：在 Web 控制台中修改并保存的参数会自动写入 `~/.codex-compress/settings.json`（当自定义 `--backup-dir` 以 `backups` 结尾时，存放于其同级的 `settings.json`，文件权限固定为 `0600`）。后续重启 `start` 时若未通过环境变量或 CLI 显式覆盖对应字段，将自动加载上次在 Web 控制台保存的配置。

### 环境变量列表

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `8787` | 本地 HTTP/SSE 代理监听端口 |
| `HOST` | `127.0.0.1` | 本地监听绑定主机地址 |
| `UPSTREAM_BASE_URL` | `https://api.openai.com/v1` | 上游中转站 Base URL（自动去除末尾 `/`） |
| `UPSTREAM_API_KEY` | 未设置 | 上游 API Key（未设置时默认透传客户端 `Authorization` 头，自动过滤本地占位 Token） |
| `UPSTREAM_MODEL` | 未设置 | 全局目标模型覆盖名称（留空则透传客户端请求中的 `model`） |
| `TURN_LIMIT` | `90` | 单会话主动触发上下文压缩与 Session 换新的轮次阈值 |
| `KEEP_RECENT_TURNS` | `6` | 压缩历史上下文时原样保留的最近完整对话轮数 |
| `ENABLE_REMOTE_COMPACT` | `false` | 是否优先尝试调用上游 `POST /v1/responses/compact`（支持 `true`/`1`/`yes`） |
| `COMPACT_MODEL` | 未设置 | 内部执行 LLM 摘要压缩时使用的专用模型（默认依次回退至 `UPSTREAM_MODEL` -> 当前请求 `model`） |
| `BACKUP_DIR` | `~/.codex-compress/backups` | Codex 原始配置备份与状态清单存储目录 |
| `REQUEST_TIMEOUT_MS` | `300000` | 上游请求超时时间（毫秒，默认 5 分钟） |

---

## 工作原理与项目结构

### 请求处理与无感换新流程

```mermaid
flowchart TD
    A["Codex CLI / Codex Desktop"] -->|"POST /v1/responses (支持 zstd 解压)"| B["codex-compress 本地代理"]
    B --> C["会话识别与加锁 (SessionStore + Anchor 增量对齐)"]
    C --> D{"达到 turnLimit (默认 90 轮) 或手动标记换新?"}
    D -->|"是 (主动换新)"| E["三层上下文压缩 + 轮换上游 session-id & prompt_cache_key"]
    D -->|"否"| F["转发上游中转站 POST /v1/responses"]
    E --> F
    F --> G["SSE Prologue Hold-Back 前序缓冲检测"]
    G --> H{"HTTP 报错或前序流出现 session_turn_limit_exceeded?"}
    H -->|"是 (同连接被动拦截, 最多重试 1 次)"| E
    H -->|"否 (收到首个有效输出事件)"| I["立即刷新 HTTP 200 头与缓冲流并透传后续 SSE"]
    I --> J["提取 response.completed Token 用量 & 更新轮次统计 / Web 看板"]
```

### 项目目录结构

```text
codex-compress/
├── package.json              # 项目配置（零 dependencies，Node >= 24）
├── tsconfig.json             # TypeScript 编译配置（NodeNext / ES2022 / strict）
├── src/
│   ├── cli.ts                # CLI 入口（start / enable / restore / status 与配置分层加载）
│   ├── config.ts             # 环境变量解析与默认配置构建
│   ├── types.ts              # 全局共享 TypeScript 类型契约
│   ├── server.ts             # 核心 HTTP/SSE 代理服务器、zstd 解压、主动/被动换新编排
│   ├── sse.ts                # SSE 解析序列化、turn_limit 检测与 Prologue Hold-Back 缓冲流
│   ├── session-store.ts      # 会话状态管理、并发互斥锁、重试去重与 Anchor 历史对齐
│   ├── compressor.ts         # 安全边界切分（call_id 配对保护）与三层上下文压缩引擎
│   ├── codex-backup.ts       # ~/.codex/config.toml 与 state_5.sqlite 可逆接管及 SHA-256 无痕还原
│   ├── settings-store.ts     # Web 控制台热配置持久化存储（0600 权限原子写入与密钥脱敏）
│   ├── stats.ts              # 实时请求/轮次/Token/延迟统计采集器与环形审计事件订阅中心
│   ├── admin-api.ts          # Web 控制台管理 API、模型探测 (/api/admin/models)、SSE 事件流与 CSRF 防护
│   └── ui.ts                 # 零外部依赖响应式中文 Web 控制面板与实时监控页面
└── test/
    ├── server.test.ts        # 代理透传、主动/被动换新、多 Epoch 续接、zstd 解压与 /v1/models 兜底测试
    ├── compressor.test.ts    # 会话锁、重试去重、工具调用配对边界、三层压缩降级与 /compact 重锚定测试
    ├── codex-backup.test.ts  # config.toml 字节级无痕还原、幂等接管、模型同步与 SQLite 会话对齐测试
    ├── admin.test.ts         # 管理 API、热配置、Token 统计、手动换新、模型拉取与 CSRF 拦截测试
    ├── settings-ui.test.ts   # settings.json 权限/合并清理、UI 结构及内联脚本语法校验、CLI 配置优先级测试
    └── stats.test.ts         # Responses API Token 用量提取、统计计数器与实时状态订阅测试
```

---

## 开发与测试

本项目所有测试均在 `os.tmpdir()` 隔离临时目录与本地 Mock 上游服务器中运行，**绝不触碰宿主机的真实 `~/.codex` 或 `~/.codex-compress` 目录**。

```bash
# TypeScript 严格类型检查
npm run typecheck

# 编译 TypeScript 至 dist/
npm run build

# 运行全部单元与集成测试（基于 Node.js 内置 node:test）
npm test
```
