/**
 * Self-contained Chinese Web Control Panel & Live Statistics Dashboard
 * for codex-compress (zero external CDN dependencies).
 */

export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>codex-compress 控制台 · 实时监控与热配置</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0b1020;
      --bg-elev: #121931;
      --bg-card: #151e38;
      --bg-input: #0e152a;
      --bg-hover: #1c2747;
      --border: #26345c;
      --text: #e8eefc;
      --text-muted: #94a3c8;
      --accent: #4f8cff;
      --accent-hover: #3b78f5;
      --green: #22c55e;
      --green-bg: rgba(34, 197, 94, 0.14);
      --amber: #f59e0b;
      --amber-bg: rgba(245, 158, 11, 0.15);
      --red: #ef4444;
      --red-bg: rgba(239, 68, 68, 0.15);
      --purple: #a855f7;
      --purple-bg: rgba(168, 85, 247, 0.16);
      --cyan: #06b6d4;
      --cyan-bg: rgba(6, 182, 212, 0.15);
      --shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    }

    @media (prefers-color-scheme: light) {
      :root:not([data-theme="dark"]) {
        --bg: #f3f6fc;
        --bg-elev: #ffffff;
        --bg-card: #ffffff;
        --bg-input: #f8fafd;
        --bg-hover: #eef3fb;
        --border: #dce4f2;
        --text: #111827;
        --text-muted: #5b6b8c;
        --accent: #2563eb;
        --accent-hover: #1d4ed8;
        --green: #16a34a;
        --green-bg: rgba(22, 163, 74, 0.12);
        --amber: #d97706;
        --amber-bg: rgba(217, 119, 6, 0.12);
        --red: #dc2626;
        --red-bg: rgba(220, 38, 38, 0.12);
        --purple: #7e22ce;
        --purple-bg: rgba(126, 34, 206, 0.11);
        --cyan: #0891b2;
        --cyan-bg: rgba(8, 145, 178, 0.12);
        --shadow: 0 4px 16px rgba(15, 23, 42, 0.06);
      }
    }

    :root[data-theme="light"] {
      --bg: #f3f6fc;
      --bg-elev: #ffffff;
      --bg-card: #ffffff;
      --bg-input: #f8fafd;
      --bg-hover: #eef3fb;
      --border: #dce4f2;
      --text: #111827;
      --text-muted: #5b6b8c;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --green: #16a34a;
      --green-bg: rgba(22, 163, 74, 0.12);
      --amber: #d97706;
      --amber-bg: rgba(217, 119, 6, 0.12);
      --red: #dc2626;
      --red-bg: rgba(220, 38, 38, 0.12);
      --purple: #7e22ce;
      --purple-bg: rgba(126, 34, 206, 0.11);
      --cyan: #0891b2;
      --cyan-bg: rgba(8, 145, 178, 0.12);
      --shadow: 0 4px 16px rgba(15, 23, 42, 0.06);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      font-size: 14px;
    }

    .container {
      max-width: 1360px;
      margin: 0 auto;
      padding: 20px 24px 48px;
    }

    /* Header */
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 16px 20px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: var(--shadow);
      margin-bottom: 20px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .brand-icon {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      background: linear-gradient(135deg, var(--accent), var(--purple));
      display: flex;
      align-items: center;
      justify-content: center;
      color: #fff;
      font-weight: 800;
      font-family: var(--mono);
      font-size: 16px;
      flex-shrink: 0;
    }

    .brand-title {
      font-size: 17px;
      font-weight: 700;
      margin: 0;
      letter-spacing: -0.01em;
    }

    .brand-sub {
      font-size: 12px;
      color: var(--text-muted);
      margin: 2px 0 0;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .topbar-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: var(--bg-input);
      color: var(--text);
    }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--amber);
    }

    .dot.live {
      background: var(--green);
      box-shadow: 0 0 0 3px var(--green-bg);
    }

    code, .mono {
      font-family: var(--mono);
    }

    .code-tag {
      font-family: var(--mono);
      font-size: 12px;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--bg-input);
      border: 1px solid var(--border);
      color: var(--text);
    }

    /* Buttons */
    button, .btn {
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 7px 13px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-input);
      color: var(--text);
      cursor: pointer;
      transition: all 0.15s ease;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    button:hover:not(:disabled) {
      background: var(--bg-hover);
    }

    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }

    .btn-success {
      background: var(--green);
      border-color: var(--green);
      color: #fff;
    }

    .btn-success:hover:not(:disabled) {
      filter: brightness(0.93);
    }

    .btn-warning {
      background: var(--amber-bg);
      border-color: var(--amber);
      color: var(--amber);
    }

    .btn-danger {
      background: var(--red-bg);
      border-color: var(--red);
      color: var(--red);
    }

    .btn-sm {
      padding: 4px 9px;
      font-size: 12px;
      border-radius: 6px;
    }

    /* Cards & Grid */
    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px 20px;
      box-shadow: var(--shadow);
      margin-bottom: 20px;
    }

    .card-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 14px;
    }

    .card-title {
      font-size: 15px;
      font-weight: 700;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    /* Codex Takeover Card */
    .codex-banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }

    .codex-meta {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px 18px;
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      font-size: 12.5px;
    }

    .meta-item span {
      color: var(--text-muted);
      display: block;
      font-size: 11.5px;
    }

    .codex-notice {
      margin-top: 12px;
      padding: 9px 13px;
      border-radius: 9px;
      background: var(--amber-bg);
      border: 1px solid var(--amber);
      color: var(--amber);
      font-size: 12.5px;
      font-weight: 600;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }

    .badge-green {
      background: var(--green-bg);
      color: var(--green);
    }

    .badge-amber {
      background: var(--amber-bg);
      color: var(--amber);
    }

    .badge-red {
      background: var(--red-bg);
      color: var(--red);
    }

    .badge-purple {
      background: var(--purple-bg);
      color: var(--purple);
    }

    .badge-cyan {
      background: var(--cyan-bg);
      color: var(--cyan);
    }

    /* KPI Cards */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
      gap: 14px;
      margin-bottom: 20px;
    }

    .kpi-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 13px;
      padding: 15px 17px;
      box-shadow: var(--shadow);
    }

    .kpi-label {
      font-size: 12px;
      color: var(--text-muted);
      font-weight: 600;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .kpi-value {
      font-size: 26px;
      font-weight: 800;
      font-family: var(--mono);
      margin: 6px 0 4px;
      letter-spacing: -0.02em;
    }

    .kpi-sub {
      font-size: 12px;
      color: var(--text-muted);
      line-height: 1.45;
    }

    /* Sessions Table */
    .table-wrap {
      overflow-x: auto;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    th, td {
      text-align: left;
      padding: 10px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
    }

    th {
      font-size: 12px;
      color: var(--text-muted);
      font-weight: 600;
      white-space: nowrap;
    }

    tr:last-child td {
      border-bottom: none;
    }

    .progress-wrap {
      min-width: 150px;
    }

    .progress-top {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      font-family: var(--mono);
      margin-bottom: 4px;
    }

    .progress-track {
      height: 7px;
      background: var(--bg-input);
      border-radius: 999px;
      overflow: hidden;
      border: 1px solid var(--border);
    }

    .progress-bar {
      height: 100%;
      border-radius: 999px;
      transition: width 0.25s ease;
    }

    .bar-green { background: var(--green); }
    .bar-amber { background: var(--amber); }
    .bar-red { background: var(--red); }

    .actions-cell {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      white-space: nowrap;
    }

    .empty-state {
      text-align: center;
      padding: 28px 16px;
      color: var(--text-muted);
      font-size: 13px;
    }

    /* Two-column lower section */
    .bottom-grid {
      display: grid;
      grid-template-columns: 1fr 1.15fr;
      gap: 20px;
      align-items: start;
    }

    @media (max-width: 980px) {
      .bottom-grid {
        grid-template-columns: 1fr;
      }
    }

    /* Config Form */
    .form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px 14px;
    }

    .form-group {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .form-group.full {
      grid-column: 1 / -1;
    }

    label {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text);
    }

    .field-hint {
      font-size: 11.5px;
      color: var(--text-muted);
    }

    input[type="text"],
    input[type="password"],
    input[type="number"],
    input[type="url"] {
      width: 100%;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-input);
      color: var(--text);
      font-family: var(--mono);
      font-size: 13px;
      outline: none;
    }

    input:focus {
      border-color: var(--accent);
    }

    .check-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12.5px;
      color: var(--text);
      cursor: pointer;
      margin-top: 2px;
    }

    .fetched-models-panel {
      margin-top: 6px;
      padding: 10px 12px;
      border-radius: 10px;
      background: var(--bg-input);
      border: 1px solid var(--border);
    }

    .fetched-models-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
      font-size: 12px;
      color: var(--text-muted);
    }

    .fetched-models-controls {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .fetched-models-filter {
      width: 150px !important;
      padding: 4px 8px !important;
      font-size: 12px !important;
      border-radius: 6px !important;
    }

    .fetched-models-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      max-height: 180px;
      overflow-y: auto;
      padding: 2px 0;
    }

    .model-chip {
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 500;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text);
      cursor: pointer;
    }

    .model-chip:hover:not(:disabled) {
      border-color: var(--accent);
      background: var(--bg-hover);
    }

    .model-chip.active {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }

    /* Audit Log */
    .audit-list {
      max-height: 460px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding-right: 4px;
    }

    .audit-item {
      padding: 10px 12px;
      border-radius: 9px;
      background: var(--bg-input);
      border: 1px solid var(--border);
      font-size: 12.5px;
    }

    .audit-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 4px;
    }

    .audit-msg {
      color: var(--text);
      word-break: break-word;
    }

    .audit-details {
      margin-top: 5px;
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--text-muted);
      word-break: break-all;
    }

    /* Toast */
    #toast-container {
      position: fixed;
      bottom: 20px;
      right: 20px;
      z-index: 9999;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .toast {
      padding: 10px 15px;
      border-radius: 9px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      color: var(--text);
      box-shadow: var(--shadow);
      font-size: 13px;
      font-weight: 600;
      animation: fadeIn 0.18s ease;
    }

    .toast.ok { border-left: 4px solid var(--green); }
    .toast.err { border-left: 4px solid var(--red); }

    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(6px); }
      to { opacity: 1; transform: translateY(0); }
    }
  </style>
</head>
<body>
  <div class="container">
    <!-- Header -->
    <header class="topbar">
      <div class="brand">
        <div class="brand-icon">CC</div>
        <div>
          <h1 class="brand-title">codex-compress 本地代理控制台</h1>
          <div class="brand-sub">
            <span>Responses API (<code>/v1/responses</code>) 90 轮自动压缩与无感换新</span>
            <span>·</span>
            <span>代理接口: <code class="code-tag" id="hdr-proxy-url">http://127.0.0.1:8787/v1</code></span>
          </div>
        </div>
      </div>
      <div class="topbar-right">
        <div class="pill" title="服务器连续运行时长">
          <span>运行时间:</span>
          <strong class="mono" id="hdr-uptime">--</strong>
        </div>
        <div class="pill" id="sse-pill">
          <span class="dot" id="sse-dot"></span>
          <span id="sse-text">实时流连接中...</span>
        </div>
        <button type="button" id="btn-refresh" title="立即刷新全部状态">刷新状态</button>
        <button type="button" id="btn-theme" title="切换深浅色主题">切换主题</button>
      </div>
    </header>

    <!-- Codex Takeover & Zero-Trace Restore Card -->
    <section class="card" id="section-codex">
      <div class="codex-banner">
        <div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <h2 class="card-title">Codex 配置一键接管与无痕还原</h2>
            <span class="badge badge-amber" id="codex-status-badge">检测中...</span>
          </div>
          <div style="font-size:12.5px;color:var(--text-muted);margin-top:4px;">
            自动备份原 <code>~/.codex/config.toml</code>（保留 SHA-256 校验与文件权限），一键注入本地压缩代理，随时无痕还原。
          </div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button type="button" class="btn-success" id="btn-codex-enable">一键备份并接管 Codex</button>
          <button type="button" class="btn-warning" id="btn-codex-restore">无痕还原原配置</button>
        </div>
      </div>
      <div class="codex-meta">
        <div class="meta-item">
          <span>目标配置文件路径 (configPath)</span>
          <code id="codex-config-path">--</code>
        </div>
        <div class="meta-item">
          <span>接管代理地址 (proxyBaseUrl)</span>
          <code id="codex-proxy-url">--</code>
        </div>
        <div class="meta-item">
          <span>当前模型 (upstreamModel)</span>
          <code id="codex-model">跟随客户端默认</code>
        </div>
        <div class="meta-item">
          <span>历史会话同步 (state_5.sqlite)</span>
          <code id="codex-aligned-threads">未激活</code>
        </div>
        <div class="meta-item">
          <span>原始备份时间 (createdAt)</span>
          <code id="codex-created-at">未激活备份</code>
        </div>
      </div>
      <div class="codex-notice">
        注意：开启接管或还原配置后，请完全退出并重启一次 Codex 客户端（Cmd+Q 后重开）以加载新的代理地址。
      </div>
    </section>

    <!-- Core Statistics KPI Cards -->
    <section class="kpi-grid" aria-label="核心统计指标">
      <div class="kpi-card">
        <div class="kpi-label">
          <span>请求总数 / 并发中</span>
          <span class="badge badge-cyan" id="kpi-inflight">并发 0</span>
        </div>
        <div class="kpi-value" id="kpi-requests">0</div>
        <div class="kpi-sub">累计转发 <code>/v1/responses</code> 请求总数</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>有效对话轮次</span>
          <span class="badge badge-purple" id="kpi-dedup">去重 0</span>
        </div>
        <div class="kpi-value" id="kpi-turns">0</div>
        <div class="kpi-sub">已完成对话轮次（自动过滤客户端重试重复计数）</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>自动压缩续接次数</span>
          <span class="badge badge-green" id="kpi-saved">节省 0 条</span>
        </div>
        <div class="kpi-value" id="kpi-rollovers">0</div>
        <div class="kpi-sub" id="kpi-rollover-detail">
          主动阈值 0 · 拦截上限 0 · 手动 0
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>Token 用量统计</span>
          <span class="badge badge-cyan" id="kpi-cached">缓存 0</span>
        </div>
        <div class="kpi-value" id="kpi-tokens">0</div>
        <div class="kpi-sub" id="kpi-token-detail">
          Input 0 · Output 0 · Reasoning 0
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>平均延迟 &amp; 错误监控</span>
          <span class="badge badge-amber" id="kpi-errors">上游错误 0</span>
        </div>
        <div class="kpi-value" id="kpi-latency">0 ms</div>
        <div class="kpi-sub" id="kpi-latency-detail">
          最近耗时 0 ms · 拦截轮次上限报错 0 次
        </div>
      </div>
    </section>

    <!-- Active Sessions Table -->
    <section class="card" id="section-sessions">
      <div class="card-header">
        <div>
          <h2 class="card-title">
            <span>活跃会话列表</span>
            <span class="badge badge-cyan" id="sessions-count">0 个会话</span>
          </h2>
        </div>
        <div style="font-size:12px;color:var(--text-muted);">
          当前单会话轮次阈值: <strong class="mono" id="sessions-turn-limit">90</strong> 轮（达到阈值或点击“下次请求压缩换新”自动无缝切换上游 Session）
        </div>
      </div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Session ID</th>
              <th>Epoch</th>
              <th>轮次进度 (当前 / 阈值)</th>
              <th>上游 Session ID</th>
              <th>模型</th>
              <th>Token 用量</th>
              <th>最后活跃</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody id="sessions-tbody">
            <tr>
              <td colspan="8" class="empty-state">暂无活跃会话，启动 Codex 发送请求后将在此实时展示。</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Bottom Grid: Hot Config + Live Audit Feed -->
    <div class="bottom-grid">
      <!-- Hot Configuration Form -->
      <section class="card" id="section-config">
        <div class="card-header">
          <h2 class="card-title">运行参数与中转站热配置</h2>
          <span class="badge badge-green">热更新免重启</span>
        </div>
        <form id="config-form">
          <div class="form-grid">
            <div class="form-group full">
              <label for="cfg-upstream-url">上游中转站 Base URL (<code>upstreamBaseUrl</code>)</label>
              <input type="url" id="cfg-upstream-url" required placeholder="https://api.openai.com/v1" />
              <span class="field-hint">仅使用 OpenAI Responses API (<code>/v1/responses</code>)，修改后立即对后续请求生效。</span>
            </div>

            <div class="form-group full">
              <label for="cfg-api-key">上游 API Key (<code>upstreamApiKey</code>，可选覆盖)</label>
              <input type="password" id="cfg-api-key" autocomplete="off" placeholder="留空则保持当前配置或透传 Codex 客户端密钥" />
              <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
                <span class="field-hint" id="cfg-api-key-status">当前状态: 未配置独立密钥（默认透传客户端 Authorization）</span>
                <label class="check-row">
                  <input type="checkbox" id="cfg-clear-api-key" />
                  <span>清除已保存的 API Key</span>
                </label>
              </div>
            </div>

            <div class="form-group full">
              <label for="cfg-upstream-model">请求模型名称 (<code>upstreamModel</code>)</label>
              <div style="display:flex;gap:8px;align-items:center;">
                <input type="text" id="cfg-upstream-model" style="flex:1;" list="preset-models" autocomplete="off" placeholder="留空则透传 Codex 客户端模型；填写则强制使用该模型（如 gpt-5.3-codex、gpt-5、o3）" />
                <button type="button" id="btn-fetch-models" style="white-space:nowrap;">获取可用模型</button>
              </div>
              <div id="fetched-models-panel" class="fetched-models-panel" style="display:none;"></div>
              <datalist id="preset-models">
                <option value="gpt-5.3-codex"></option>
                <option value="gpt-5.2-codex"></option>
                <option value="gpt-5-codex"></option>
                <option value="gpt-5"></option>
                <option value="gpt-5-mini"></option>
                <option value="o3"></option>
                <option value="o4-mini"></option>
                <option value="codex-mini-latest"></option>
              </datalist>
              <span class="field-hint">填写后所有 <code>/v1/responses</code> 请求将自动使用此模型（立即热生效；若已开启 Codex 接管也会同步写入 <code>config.toml</code>），清空并保存即可恢复透传客户端默认模型。</span>
            </div>

            <div class="form-group">
              <label for="cfg-turn-limit">自动压缩轮次阈值 (<code>turnLimit</code>)</label>
              <input type="number" id="cfg-turn-limit" min="1" max="10000" required />
              <span class="field-hint">建议设为中转站上限前（如 90 轮）</span>
            </div>

            <div class="form-group">
              <label for="cfg-keep-recent">保留最近完整轮数 (<code>keepRecentTurns</code>)</label>
              <input type="number" id="cfg-keep-recent" min="1" max="500" required />
              <span class="field-hint">压缩时原样保留的最近对话轮次</span>
            </div>

            <div class="form-group">
              <label for="cfg-compact-model">摘要压缩专用模型 (<code>compactModel</code>)</label>
              <input type="text" id="cfg-compact-model" list="preset-models" placeholder="默认跟随当前会话模型" />
              <label class="check-row">
                <input type="checkbox" id="cfg-clear-compact-model" />
                <span>清除自定义压缩模型</span>
              </label>
            </div>

            <div class="form-group">
              <label for="cfg-timeout">请求超时毫秒 (<code>requestTimeoutMs</code>)</label>
              <input type="number" id="cfg-timeout" min="1000" step="1000" required />
              <span class="field-hint">默认 300000 ms (5 分钟)</span>
            </div>

            <div class="form-group full">
              <label class="check-row">
                <input type="checkbox" id="cfg-remote-compact" />
                <span>优先尝试上游原生 <code>POST /v1/responses/compact</code> 接口（失败自动降级为 LLM 摘要 / 结构裁剪）</span>
              </label>
            </div>
          </div>

          <div style="margin-top:16px;display:flex;justify-content:flex-end;gap:10px;">
            <button type="submit" class="btn-primary" id="btn-save-config">保存并立即生效</button>
          </div>
        </form>
      </section>

      <!-- Live Audit Events -->
      <section class="card" id="section-audit">
        <div class="card-header">
          <h2 class="card-title">
            <span>实时请求与压缩审计日志</span>
            <span class="badge badge-purple" id="audit-count">0 条记录</span>
          </h2>
          <button type="button" class="btn-danger btn-sm" id="btn-reset-stats">清空统计与日志</button>
        </div>
        <div class="audit-list" id="audit-list">
          <div class="empty-state">暂无审计事件，等待请求或操作触发...</div>
        </div>
      </section>
    </div>
  </div>

  <div id="toast-container"></div>

  <script>
    (function () {
      var DEFAULT_PRESET_MODELS = [
        'gpt-5.3-codex',
        'gpt-5.2-codex',
        'gpt-5-codex',
        'gpt-5',
        'gpt-5-mini',
        'o3',
        'o4-mini',
        'codex-mini-latest'
      ];

      var state = {
        stats: null,
        config: null,
        codex: null,
        events: [],
        fetchedModels: [],
        modelFilter: '',
        formDirty: false,
        startedAtMs: null,
        baseUptimeMs: 0,
        lastSyncPerf: performance.now()
      };

      function $(id) {
        return document.getElementById(id);
      }

      function escapeHtml(val) {
        if (val === null || val === undefined) return '';
        return String(val)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function fmtNum(n) {
        if (typeof n !== 'number' || !isFinite(n)) return '0';
        return n.toLocaleString('zh-CN');
      }

      function fmtDuration(ms) {
        if (!ms || ms < 0) return '0s';
        var sec = Math.floor(ms / 1000);
        var d = Math.floor(sec / 86400);
        var h = Math.floor((sec % 86400) / 3600);
        var m = Math.floor((sec % 3600) / 60);
        var s = sec % 60;
        var parts = [];
        if (d > 0) parts.push(d + 'd');
        if (h > 0 || d > 0) parts.push(h + 'h');
        if (m > 0 || h > 0 || d > 0) parts.push(m + 'm');
        parts.push(s + 's');
        return parts.join(' ');
      }

      function fmtTime(ts) {
        if (!ts) return '--';
        var d = new Date(ts);
        if (isNaN(d.getTime())) return String(ts);
        return d.toLocaleTimeString('zh-CN', { hour12: false });
      }

      function fmtDateTime(ts) {
        if (!ts) return '--';
        var d = new Date(ts);
        if (isNaN(d.getTime())) return String(ts);
        return d.toLocaleString('zh-CN', { hour12: false });
      }

      function shortId(id) {
        if (!id) return '--';
        if (id.length <= 18) return id;
        return id.slice(0, 8) + '…' + id.slice(-6);
      }

      function showToast(msg, isErr) {
        var box = $('toast-container');
        var el = document.createElement('div');
        el.className = 'toast ' + (isErr ? 'err' : 'ok');
        el.textContent = msg;
        box.appendChild(el);
        setTimeout(function () {
          if (el.parentNode) el.parentNode.removeChild(el);
        }, 3400);
      }

      async function apiCall(url, method, body) {
        var opts = {
          method: method || 'GET',
          headers: {}
        };
        if (body !== undefined) {
          opts.headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(body);
        }
        var res = await fetch(url, opts);
        var data = null;
        try {
          data = await res.json();
        } catch (_e) {
          data = null;
        }
        if (!res.ok) {
          var errMsg = (data && data.error && (data.error.message || data.error)) || ('请求失败 (' + res.status + ')');
          throw new Error(typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg));
        }
        return data;
      }

      function renderCodex(codex, config) {
        if (!codex) return;
        var badge = $('codex-status-badge');
        var enableBtn = $('btn-codex-enable');
        var restoreBtn = $('btn-codex-restore');

        if (codex.active) {
          badge.className = 'badge badge-green';
          badge.textContent = '已接管 (原配置已安全备份)';
          enableBtn.textContent = '重新同步代理端口配置';
          restoreBtn.disabled = false;
        } else {
          badge.className = 'badge badge-amber';
          badge.textContent = '未接管';
          enableBtn.textContent = '一键备份并接管 Codex';
          restoreBtn.disabled = true;
        }

        $('codex-config-path').textContent = codex.configPath || '--';
        var fallbackProxy = config ? ('http://' + config.host + ':' + config.port + '/v1') : '--';
        $('codex-proxy-url').textContent = codex.proxyBaseUrl || fallbackProxy;
        $('codex-model').textContent =
          (config && config.upstreamModel) || codex.configuredModel || '跟随客户端默认';
        $('codex-aligned-threads').textContent = codex.active
          ? ('历史会话同步: 已对齐 ' + fmtNum(codex.alignedThreadsCount || 0) + ' 个会话')
          : '未激活';
        $('codex-created-at').textContent = codex.active && codex.createdAt
          ? fmtDateTime(codex.createdAt)
          : '未激活备份';
      }

      function renderKpis(stats, config) {
        if (!stats) return;
        var t = stats.totals || {};
        var u = t.tokenUsage || {};
        var byM = stats.byMethod || {};

        if (config) {
          var proxyAddr = 'http://' + config.host + ':' + config.port + '/v1';
          $('hdr-proxy-url').textContent = proxyAddr;
          $('sessions-turn-limit').textContent = String(config.turnLimit || 90);
        }

        state.baseUptimeMs = stats.uptimeMs || 0;
        state.lastSyncPerf = performance.now();
        $('hdr-uptime').textContent = fmtDuration(state.baseUptimeMs);

        $('kpi-requests').textContent = fmtNum(t.requests || 0);
        $('kpi-inflight').textContent = '并发 ' + fmtNum(t.inFlight || 0);

        $('kpi-turns').textContent = fmtNum(t.turns || 0);
        $('kpi-dedup').textContent = '去重 ' + fmtNum(t.deduplicatedRetries || 0);

        $('kpi-rollovers').textContent = fmtNum(t.rollovers || 0);
        $('kpi-saved').textContent = '节省 ' + fmtNum(t.itemsSaved || 0) + ' 条';
        $('kpi-rollover-detail').textContent =
          '主动阈值 ' + fmtNum(t.proactiveRollovers || 0) +
          ' · 拦截上限 ' + fmtNum(t.reactiveRollovers || 0) +
          ' · 手动 ' + fmtNum(t.manualRollovers || 0) +
          ' (摘要 ' + fmtNum(byM.llm_summary || 0) +
          ' / 远端 ' + fmtNum(byM.remote_compact || 0) +
          ' / 裁剪 ' + fmtNum(byM.structural_prune || 0) + ')';

        $('kpi-tokens').textContent = fmtNum(u.totalTokens || 0);
        $('kpi-cached').textContent = 'Cached ' + fmtNum(u.cachedTokens || 0);
        $('kpi-token-detail').textContent =
          'Input ' + fmtNum(u.inputTokens || 0) +
          ' · Output ' + fmtNum(u.outputTokens || 0) +
          ' · Reasoning ' + fmtNum(u.reasoningTokens || 0);

        $('kpi-latency').textContent = fmtNum(Math.round(t.avgLatencyMs || 0)) + ' ms';
        var errBadge = $('kpi-errors');
        errBadge.textContent = '上游错误 ' + fmtNum(t.upstreamErrors || 0);
        errBadge.className = (t.upstreamErrors || 0) > 0 ? 'badge badge-red' : 'badge badge-green';
        $('kpi-latency-detail').textContent =
          '最近 ' + fmtNum(Math.round(t.lastLatencyMs || 0)) + ' ms · 拦截 session_turn_limit_exceeded ' + fmtNum(t.turnLimitIntercepted || 0) + ' 次';
      }

      function renderSessions(sessions, turnLimit) {
        var tbody = $('sessions-tbody');
        var list = Array.isArray(sessions) ? sessions : [];
        var limit = turnLimit || 90;
        $('sessions-count').textContent = list.length + ' 个会话';

        if (list.length === 0) {
          tbody.innerHTML = '<tr><td colspan="8" class="empty-state">暂无活跃会话，启动 Codex 发送请求后将在此实时展示。</td></tr>';
          return;
        }

        var sorted = list.slice().sort(function (a, b) {
          return (b.updatedAt || 0) - (a.updatedAt || 0);
        });

        var html = '';
        for (var i = 0; i < sorted.length; i++) {
          var s = sorted[i];
          var ratio = Math.min(100, Math.round(((s.turnCount || 0) / limit) * 100));
          var barClass = 'bar-green';
          if (ratio >= 90 || s.forceRolloverNext) barClass = 'bar-red';
          else if (ratio >= 70) barClass = 'bar-amber';

          var badges = '';
          if (s.inFlight > 0) {
            badges += ' <span class="badge badge-cyan">请求中 ' + escapeHtml(s.inFlight) + '</span>';
          }
          if (s.forceRolloverNext) {
            badges += ' <span class="badge badge-amber">下次请求压缩</span>';
          }

          var tok = s.tokenUsage || {};
          var encId = encodeURIComponent(s.virtualSessionId);

          html += '<tr>' +
            '<td>' +
              '<code class="code-tag" title="' + escapeHtml(s.virtualSessionId) + '">' + escapeHtml(shortId(s.virtualSessionId)) + '</code>' +
              badges +
            '</td>' +
            '<td>' +
              '<span class="badge badge-purple">Epoch ' + escapeHtml(s.epoch) + '</span>' +
              '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">累计换新 ' + fmtNum(s.rolloverCount || 0) + ' 次</div>' +
            '</td>' +
            '<td class="progress-wrap">' +
              '<div class="progress-top">' +
                '<span>' + fmtNum(s.turnCount || 0) + ' / ' + fmtNum(limit) + ' 轮</span>' +
                '<span style="color:var(--text-muted);">总 ' + fmtNum(s.totalTurns || 0) + ' 轮</span>' +
              '</div>' +
              '<div class="progress-track"><div class="progress-bar ' + barClass + '" style="width:' + ratio + '%"></div></div>' +
            '</td>' +
            '<td><code class="code-tag" title="' + escapeHtml(s.upstreamSessionId) + '">' + escapeHtml(shortId(s.upstreamSessionId)) + '</code></td>' +
            '<td><span class="mono" style="font-size:12px;">' + escapeHtml(s.lastModel || '-') + '</span></td>' +
            '<td style="font-size:12px;" class="mono">' +
              '<div>总 ' + fmtNum(tok.totalTokens || 0) + '</div>' +
              '<div style="color:var(--text-muted);font-size:11px;">In ' + fmtNum(tok.inputTokens || 0) + ' / Out ' + fmtNum(tok.outputTokens || 0) + '</div>' +
            '</td>' +
            '<td style="font-size:12px;color:var(--text-muted);white-space:nowrap;">' + escapeHtml(fmtTime(s.updatedAt)) + '</td>' +
            '<td>' +
              '<div class="actions-cell">' +
                '<button type="button" class="btn-sm btn-primary" data-action="rollover" data-sid="' + escapeHtml(encId) + '"' + (s.forceRolloverNext ? ' disabled' : '') + '>下次请求压缩换新</button>' +
                '<button type="button" class="btn-sm" data-action="reset" data-sid="' + escapeHtml(encId) + '">重置</button>' +
                '<button type="button" class="btn-sm btn-danger" data-action="delete" data-sid="' + escapeHtml(encId) + '">删除</button>' +
              '</div>' +
            '</td>' +
          '</tr>';
        }
        tbody.innerHTML = html;
      }

      function populateConfigForm(config, force) {
        if (!config) return;
        if (state.formDirty && !force) {
          updateApiKeyStatusHint(config);
          return;
        }
        $('cfg-upstream-url').value = config.upstreamBaseUrl || '';
        $('cfg-api-key').value = '';
        $('cfg-clear-api-key').checked = false;
        $('cfg-upstream-model').value = config.upstreamModel || '';
        $('cfg-turn-limit').value = String(config.turnLimit || 90);
        $('cfg-keep-recent').value = String(config.keepRecentTurns || 6);
        $('cfg-compact-model').value = config.compactModel || '';
        $('cfg-clear-compact-model').checked = false;
        $('cfg-timeout').value = String(config.requestTimeoutMs || 300000);
        $('cfg-remote-compact').checked = Boolean(config.enableRemoteCompact);
        updateApiKeyStatusHint(config);
        updateActiveModelChips();
        state.formDirty = false;
      }

      function updatePresetDatalist(fetched) {
        var dl = $('preset-models');
        if (!dl) return;
        while (dl.firstChild) {
          dl.removeChild(dl.firstChild);
        }
        var seen = {};
        var combined = [];
        var i;
        if (Array.isArray(fetched)) {
          for (i = 0; i < fetched.length; i++) {
            if (fetched[i] && !seen[fetched[i]]) {
              seen[fetched[i]] = true;
              combined.push(fetched[i]);
            }
          }
        }
        for (i = 0; i < DEFAULT_PRESET_MODELS.length; i++) {
          var preset = DEFAULT_PRESET_MODELS[i];
          if (!seen[preset]) {
            seen[preset] = true;
            combined.push(preset);
          }
        }
        for (i = 0; i < combined.length; i++) {
          var opt = document.createElement('option');
          opt.value = combined[i];
          dl.appendChild(opt);
        }
      }

      function updateActiveModelChips() {
        var panel = $('fetched-models-panel');
        if (!panel) return;
        var current = $('cfg-upstream-model').value.trim();
        var chips = panel.querySelectorAll('.model-chip');
        for (var i = 0; i < chips.length; i++) {
          var chip = chips[i];
          if (chip.getAttribute('data-model') === current && current !== '') {
            chip.classList.add('active');
          } else {
            chip.classList.remove('active');
          }
        }
      }

      function renderFetchedModelsChips(chipsBox) {
        while (chipsBox.firstChild) {
          chipsBox.removeChild(chipsBox.firstChild);
        }
        var kw = (state.modelFilter || '').trim().toLowerCase();
        var current = $('cfg-upstream-model').value.trim();
        var list = state.fetchedModels || [];
        var matched = 0;

        for (var i = 0; i < list.length; i++) {
          var modelId = list[i];
          if (kw && modelId.toLowerCase().indexOf(kw) === -1) continue;
          matched++;
          var chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'model-chip' + (modelId === current && current !== '' ? ' active' : '');
          chip.setAttribute('data-model', modelId);
          chip.textContent = modelId;
          chipsBox.appendChild(chip);
        }

        if (matched === 0) {
          var empty = document.createElement('span');
          empty.style.fontSize = '12px';
          empty.style.color = 'var(--text-muted)';
          empty.textContent = '未找到匹配的模型';
          chipsBox.appendChild(empty);
        }
      }

      function renderFetchedModelsPanel() {
        var panel = $('fetched-models-panel');
        var list = state.fetchedModels || [];
        if (!panel || list.length === 0) {
          if (panel) panel.style.display = 'none';
          return;
        }

        while (panel.firstChild) {
          panel.removeChild(panel.firstChild);
        }

        var header = document.createElement('div');
        header.className = 'fetched-models-header';

        var title = document.createElement('span');
        title.textContent = '已从中转站获取 ' + fmtNum(list.length) + ' 个可用模型（点击即可填入）';
        header.appendChild(title);

        var controls = document.createElement('div');
        controls.className = 'fetched-models-controls';

        var chipsBox = document.createElement('div');
        chipsBox.className = 'fetched-models-chips';

        if (list.length > 10) {
          var filterInput = document.createElement('input');
          filterInput.type = 'text';
          filterInput.id = 'fetched-models-filter';
          filterInput.className = 'fetched-models-filter';
          filterInput.placeholder = '筛选模型...';
          filterInput.value = state.modelFilter || '';
          filterInput.addEventListener('input', function () {
            state.modelFilter = filterInput.value;
            renderFetchedModelsChips(chipsBox);
          });
          filterInput.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') ev.preventDefault();
          });
          controls.appendChild(filterInput);
        }

        var collapseBtn = document.createElement('button');
        collapseBtn.type = 'button';
        collapseBtn.className = 'btn-sm';
        collapseBtn.textContent = '收起';
        collapseBtn.addEventListener('click', function () {
          panel.style.display = 'none';
        });
        controls.appendChild(collapseBtn);

        header.appendChild(controls);
        panel.appendChild(header);

        renderFetchedModelsChips(chipsBox);
        panel.appendChild(chipsBox);
        panel.style.display = 'block';
      }

      function updateApiKeyStatusHint(config) {
        var hint = $('cfg-api-key-status');
        var input = $('cfg-api-key');
        if (config.hasUpstreamApiKey && config.maskedUpstreamApiKey) {
          hint.textContent = '当前已配置密钥: ' + config.maskedUpstreamApiKey + '（留空保持不变）';
          input.placeholder = '已配置 ' + config.maskedUpstreamApiKey + '（输入新密钥可覆盖）';
        } else {
          hint.textContent = '当前状态: 未配置独立密钥（默认透传客户端 Authorization）';
          input.placeholder = '留空则透传 Codex 客户端 Authorization 密钥';
        }
      }

      function badgeForEventType(type) {
        if (type === 'rollover') return '<span class="badge badge-green">rollover · 压缩换新</span>';
        if (type === 'error') return '<span class="badge badge-red">error · 异常/拦截</span>';
        if (type === 'config') return '<span class="badge badge-purple">config · 配置变更</span>';
        if (type === 'codex') return '<span class="badge badge-amber">codex · 接管状态</span>';
        return '<span class="badge badge-cyan">request · 请求</span>';
      }

      function renderAuditEvents() {
        var box = $('audit-list');
        var list = state.events || [];
        $('audit-count').textContent = list.length + ' 条记录';

        if (list.length === 0) {
          box.innerHTML = '<div class="empty-state">暂无审计事件，等待请求或操作触发...</div>';
          return;
        }

        var html = '';
        for (var i = 0; i < list.length; i++) {
          var ev = list[i];
          var sidTag = ev.sessionId
            ? '<code class="code-tag" title="' + escapeHtml(ev.sessionId) + '">' + escapeHtml(shortId(ev.sessionId)) + '</code>'
            : '';
          var detailsStr = '';
          if (ev.details && Object.keys(ev.details).length > 0) {
            detailsStr = '<div class="audit-details">' + escapeHtml(JSON.stringify(ev.details)) + '</div>';
          }
          html += '<div class="audit-item">' +
            '<div class="audit-head">' +
              '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                badgeForEventType(ev.type) +
                sidTag +
              '</div>' +
              '<span class="mono" style="font-size:11.5px;color:var(--text-muted);">' + escapeHtml(fmtTime(ev.timestamp)) + '</span>' +
            '</div>' +
            '<div class="audit-msg">' + escapeHtml(ev.message) + '</div>' +
            detailsStr +
          '</div>';
        }
        box.innerHTML = html;
      }

      async function refreshOverview(forceForm) {
        try {
          var data = await apiCall('/api/admin/overview', 'GET');
          state.stats = data.stats;
          state.config = data.config;
          state.codex = data.codex;

          if (data.stats && Array.isArray(data.stats.recentEvents)) {
            // recentEvents may be oldest-first or newest-first; normalize to newest-first by id
            state.events = data.stats.recentEvents.slice().sort(function (a, b) {
              return (b.id || 0) - (a.id || 0);
            });
          }

          renderCodex(state.codex, state.config);
          renderKpis(state.stats, state.config);
          renderSessions(state.stats ? state.stats.sessions : [], state.config ? state.config.turnLimit : 90);
          populateConfigForm(state.config, Boolean(forceForm));
          renderAuditEvents();
        } catch (err) {
          showToast('获取监控状态失败: ' + err.message, true);
        }
      }

      var refreshTimer = null;
      function scheduleOverviewRefresh() {
        if (refreshTimer) return;
        refreshTimer = setTimeout(function () {
          refreshTimer = null;
          refreshOverview(false);
        }, 300);
      }

      function connectSse() {
        if (typeof EventSource === 'undefined') return;
        var es = new EventSource('/api/admin/events');

        es.onopen = function () {
          $('sse-dot').className = 'dot live';
          $('sse-text').textContent = '实时流已连接';
        };

        es.onerror = function () {
          $('sse-dot').className = 'dot';
          $('sse-text').textContent = '实时流重连中...';
        };

        es.addEventListener('state', function () {
          scheduleOverviewRefresh();
        });

        es.addEventListener('audit', function (e) {
          try {
            var ev = JSON.parse(e.data);
            var exists = state.events.some(function (item) { return item.id === ev.id; });
            if (!exists) {
              state.events.unshift(ev);
              if (state.events.length > 100) state.events.length = 100;
              renderAuditEvents();
            }
            scheduleOverviewRefresh();
          } catch (_err) {
            // ignore malformed event
          }
        });
      }

      // Event bindings
      $('btn-refresh').addEventListener('click', function () {
        refreshOverview(false).then(function () {
          showToast('状态已刷新');
        });
      });

      $('btn-theme').addEventListener('click', function () {
        var root = document.documentElement;
        var current = root.getAttribute('data-theme');
        var next = current === 'light' ? 'dark' : 'light';
        root.setAttribute('data-theme', next);
      });

      $('btn-codex-enable').addEventListener('click', async function () {
        var btn = $('btn-codex-enable');
        btn.disabled = true;
        try {
          var res = await apiCall('/api/admin/codex/enable', 'POST', {});
          state.codex = res.codex;
          renderCodex(state.codex, state.config);
          showToast('已备份原配置并成功接管 Codex！');
          scheduleOverviewRefresh();
        } catch (err) {
          showToast('接管 Codex 失败: ' + err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      $('btn-codex-restore').addEventListener('click', async function () {
        var btn = $('btn-codex-restore');
        btn.disabled = true;
        try {
          var res = await apiCall('/api/admin/codex/restore', 'POST', {});
          state.codex = res.codex;
          renderCodex(state.codex, state.config);
          showToast('已无痕还原 ~/.codex/config.toml 并清理备份！');
          scheduleOverviewRefresh();
        } catch (err) {
          showToast('还原配置失败: ' + err.message, true);
        } finally {
          renderCodex(state.codex, state.config);
        }
      });

      $('sessions-tbody').addEventListener('click', async function (e) {
        var target = e.target;
        if (!target || target.tagName !== 'BUTTON') return;
        var action = target.getAttribute('data-action');
        var encSid = target.getAttribute('data-sid');
        if (!action || !encSid) return;

        target.disabled = true;
        try {
          if (action === 'rollover') {
            await apiCall('/api/admin/sessions/' + encSid + '/rollover', 'POST', {});
            showToast('已标记会话：将在下次请求时自动压缩并切换新上游会话');
          } else if (action === 'reset') {
            await apiCall('/api/admin/sessions/' + encSid + '/reset', 'POST', {});
            showToast('会话轮次计数与压缩前缀已重置');
          } else if (action === 'delete') {
            await apiCall('/api/admin/sessions/' + encSid, 'DELETE');
            showToast('会话记录已移除');
          }
          await refreshOverview(false);
        } catch (err) {
          showToast('会话操作失败: ' + err.message, true);
          target.disabled = false;
        }
      });

      $('config-form').addEventListener('input', function (e) {
        if (e.target && e.target.id === 'fetched-models-filter') return;
        state.formDirty = true;
      });

      $('cfg-upstream-model').addEventListener('input', function () {
        updateActiveModelChips();
      });

      $('fetched-models-panel').addEventListener('click', function (e) {
        var target = e.target;
        if (!target || !target.classList || !target.classList.contains('model-chip')) return;
        var modelId = target.getAttribute('data-model');
        if (!modelId) return;
        $('cfg-upstream-model').value = modelId;
        state.formDirty = true;
        updateActiveModelChips();
        showToast('已填入模型: ' + modelId + '（点击“保存并立即生效”后应用）');
      });

      $('btn-fetch-models').addEventListener('click', async function () {
        var btn = $('btn-fetch-models');
        btn.disabled = true;
        btn.textContent = '获取中...';
        try {
          var urlVal = $('cfg-upstream-url').value.trim();
          var apiKeyVal = $('cfg-api-key').value.trim();
          var clearKey = $('cfg-clear-api-key').checked;
          var reqBody = {
            clearUpstreamApiKey: clearKey
          };
          if (urlVal) {
            reqBody.upstreamBaseUrl = urlVal;
          }
          if (apiKeyVal && !clearKey) {
            reqBody.upstreamApiKey = apiKeyVal;
          }

          var res = await apiCall('/api/admin/models', 'POST', reqBody);
          var models = (res && Array.isArray(res.models)) ? res.models : [];
          if (models.length === 0) {
            showToast('中转站返回的模型列表为空，请手动输入模型名称', true);
            return;
          }
          state.fetchedModels = models;
          state.modelFilter = '';
          updatePresetDatalist(models);
          renderFetchedModelsPanel();
          showToast('成功获取 ' + models.length + ' 个可用模型');
        } catch (err) {
          showToast(err.message || '获取模型列表失败', true);
        } finally {
          btn.disabled = false;
          btn.textContent = '获取可用模型';
        }
      });

      $('config-form').addEventListener('submit', async function (e) {
        e.preventDefault();
        var btn = $('btn-save-config');
        btn.disabled = true;

        try {
          var upstreamBaseUrl = $('cfg-upstream-url').value.trim();
          var apiKeyVal = $('cfg-api-key').value.trim();
          var clearUpstreamApiKey = $('cfg-clear-api-key').checked;
          var upstreamModelVal = $('cfg-upstream-model').value.trim();
          var turnLimit = parseInt($('cfg-turn-limit').value, 10);
          var keepRecentTurns = parseInt($('cfg-keep-recent').value, 10);
          var compactModelVal = $('cfg-compact-model').value.trim();
          var clearCompactModel = $('cfg-clear-compact-model').checked ||
            (compactModelVal === '' && Boolean(state.config && state.config.compactModel));
          var requestTimeoutMs = parseInt($('cfg-timeout').value, 10);
          var enableRemoteCompact = $('cfg-remote-compact').checked;

          var payload = {
            upstreamBaseUrl: upstreamBaseUrl,
            clearUpstreamApiKey: clearUpstreamApiKey,
            turnLimit: turnLimit,
            keepRecentTurns: keepRecentTurns,
            enableRemoteCompact: enableRemoteCompact,
            clearCompactModel: clearCompactModel,
            requestTimeoutMs: requestTimeoutMs
          };

          if (upstreamModelVal) {
            payload.upstreamModel = upstreamModelVal;
            payload.clearUpstreamModel = false;
          } else {
            payload.clearUpstreamModel = true;
          }

          if (apiKeyVal && !clearUpstreamApiKey) {
            payload.upstreamApiKey = apiKeyVal;
          }
          if (compactModelVal && !clearCompactModel) {
            payload.compactModel = compactModelVal;
          }

          var res = await apiCall('/api/admin/config', 'PATCH', payload);
          state.config = res.config;
          state.formDirty = false;
          await refreshOverview(true);
          showToast('配置已保存并立即生效！');
        } catch (err) {
          showToast('保存配置失败: ' + err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      $('btn-reset-stats').addEventListener('click', async function () {
        var btn = $('btn-reset-stats');
        btn.disabled = true;
        try {
          await apiCall('/api/admin/stats/reset', 'POST', {});
          state.events = [];
          await refreshOverview(false);
          showToast('统计指标与审计日志已清空');
        } catch (err) {
          showToast('清空统计失败: ' + err.message, true);
        } finally {
          btn.disabled = false;
        }
      });

      // Live uptime ticker every second
      setInterval(function () {
        if (state.stats) {
          var elapsed = performance.now() - state.lastSyncPerf;
          $('hdr-uptime').textContent = fmtDuration(state.baseUptimeMs + elapsed);
        }
      }, 1000);

      // 3-second polling fallback so in-flight sessions & stats stay fresh
      setInterval(function () {
        if (!document.hidden) {
          refreshOverview(false);
        }
      }, 3000);

      // Initial load + SSE stream
      refreshOverview(true);
      connectSse();
    })();
  </script>
</body>
</html>
`;
}
