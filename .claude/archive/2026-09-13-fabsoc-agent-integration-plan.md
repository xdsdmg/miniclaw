# 用 miniclaw 改造 fab-soc 的 /search 页面为 AI Agent 对话框

## Context

**问题**：fab-soc 的 `/search` 页面目前是传统搜索页（搜机台/外设 → 渲染档案卡片）。但工厂安全运营的真实问题往往是跨实体的开放性问题，例如「ET-101 最近为什么频繁报警」「这台机台插过哪些可疑 U 盘」「A2 厂区待处置的高危告警有哪些」——这些没有对应的固定查询界面，人只能手工组合筛选条件。

**目标**：把 `/search` 改造成以对话为主的 AI Agent 界面。用户用自然语言提问，Agent 自主调用工具去查机台、外设、告警，并给出分析结论。保留顶部搜索框作为确定性快捷入口（命中直接渲染现有卡片，不经过 LLM）。

**为什么基于 miniclaw**：它已具备 Agent 循环、hook 架构、多 provider LLM 层、express + SSE 服务端、可用的 `TaskEvent` 设计草案（`docs/architecture-design.md`），缺的只是「领域工具」和「token 级流式打通」两块。

**已确认的决策**：

| 决策 | 选定方案 |
|------|---------|
| 部署形态 | 独立 Node 服务（sidecar）—— fab-soc-be 是 Go，miniclaw 无法内嵌 |
| 工具取数 | 调用 fab-soc-be 现有 REST API（服务端调用，绕开无 CORS 的问题） |
| LLM | 内网自部署 OpenAI 兼容端点（vLLM/Ollama），走已有 `createOpenAICompatibleProvider` 兜底 |
| 首期范围 | 最小闭环：流式对话 + 机台/外设/告警**只读**工具，单会话不持久化 |
| 页面形态 | 对话为主，顶部保留搜索框 |
| 回复渲染 | Markdown 正文 + 工具调用卡片 |

---

## 架构总览

```
浏览器 (React 19)
  └─ /search 页面：搜索框（保留，直连 /api）+ 对话框（新增）
       │  fetch + ReadableStream（POST SSE，绕过 axios 拦截器）
       ↓  /agent/chat/stream        ← Vite proxy /agent → 127.0.0.1:3001
miniclaw sidecar (Node, 新增 src/fabsoc-server.ts, 端口 3001)
  ├─ SessionStore   按 sessionId 持有 Context.history（内存，带 LRU + TTL）
  ├─ Agent          streaming: true, enableMemory: false, 只注册 fab-soc 工具
  └─ FabSocClient   HTTP → http://127.0.0.1:8889/api/*
                                        ↓
fab-soc-be (Go / Hertz, 8889)   ← 现有接口，零改动
```

**关键收益**：`src/server.ts`、`src/cli.ts`、`src/tools.ts` 完全不动，fab-soc 的接线全部落在新文件里 —— 既有 CLI/无头服务的回归面为零。

---

## 一、miniclaw 核心改造

### 1.1 前置修复：构建产物不可用（阻塞项）

`package.json:9` 的 `build` 是裸 `tsc`，而 `tsconfig.json:23-30` 定义了 `@src/*` `@llm/*` `@memory/*` 别名，`tsc-alias` 装了但没接进脚本。实测 `node dist/cli.js` 直接 `MODULE_NOT_FOUND: '@llm/providers/deepseek'`，`dist/agent.js` 里仍是 `require("@memory/hooks")`。**`npm start` 从未可用过**，只有 `npm run dev`（ts-node + `tsconfig-paths/register`）能跑。

改为 `"build": "tsc && tsc-alias"`，并验证 `grep -r '@src/\|@llm/\|@memory/' dist/*.js` 为空。

### 1.2 工具注册表（让工具可插拔）

现在工具是 `tools-schema.ts` 的静态数组 + `tools.ts` 里 453 行的硬编码 `switch`，无法按场景替换。

新增 `src/tool-registry.ts`：

```ts
export interface ToolDefinition {
  name: string;
  description: string;                      // 注入 system prompt
  parameters: Record<string, unknown>;      // OpenAI function-calling JSON Schema
  handler: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string>;
}
export class ToolRegistry {
  register(def): void; registerAll(defs): void; get(name); list();
  toSchema(): Array<{type:'function'; function:{...}}>;   // 喂给 LLM
  async execute(name, args, ctx?): Promise<string>;
}
export function createBuiltinToolRegistry(): ToolRegistry;  // 包装现有 9 个工具
```

**`src/tools.ts` 一行不改** —— 只是把它的方法包成 `ToolDefinition`，安全校验逻辑原样保留。

`agent.ts` 改动点（4 处耦合，均已在源码中确认）：

| 行 | 改动 |
|---|---|
| L21-22 | 删掉 `ToolExecutor` 与 `tools` 的 import（移入 registry） |
| L167 / L180 | `private toolExecutor` → `private toolRegistry`；`config.toolRegistry ?? createBuiltinToolRegistry()` |
| L297 | `extractToolDescriptions(this.toolRegistry.toSchema())` |
| L379 | 传给 LLM 的 `tools` 参数改用 `this.toolRegistry.toSchema()` |
| L444 | `this.toolRegistry.execute(toolName, args, {signal})` |

`AgentConfig` 增加 `toolRegistry?: ToolRegistry`、`streaming?: boolean`（默认 `false`，保证 CLI 与既有测试走原路径）、`includeToolDescriptions?: boolean`（默认 `true`）。

`prompt.ts:132` 的 `extractToolDescriptions(toolsArray: typeof tools)` 被字面量类型锁死，需放宽为结构化的 `readonly ToolSchemaLike[]`。

> **`includeToolDescriptions: false` 的动机**：`ContextBuilder.getSystemContent()` 会把工具描述注入 system prompt，而 `generateResponse`/`streamResponse` 又通过 `tools` 参数发一遍完整 schema —— 每个工具被描述两次。9 个内置工具无所谓，但叠加大段 fab-soc system prompt + 小上下文的自建模型就值得省。

### 1.3 排除危险工具（结构上不可能被调用）

fab-soc 的 agent 用一个**只注册 6 个领域工具**的 registry 构造。`bash`/`python`/`file_*`/`web_*` 从未注册，因此既不出现在 LLM 的 schema 里，也不出现在 system prompt 里，`registry.execute('bash', ...)` 直接抛 `Unknown tool`。这比黑名单强，而且进程内根本不会构造 `child_process` 那套执行面。

### 1.4 修复工具参数解析崩溃（高优先级）

`agent.ts:419` 的 `JSON.parse(toolCall.function.arguments)` **在 try 块（L443 才开始）之外**。自建模型（尤其未做 tool-tuning 的）产出畸形 JSON 是常态，一旦触发会直接抛出 `runLoop`，整个任务失败而不是产生一条工具错误。

改为：解析失败时压入一条 `role:'tool'` 消息说明「参数 JSON 非法，请重新发起调用」并 `continue`，把致命崩溃变成自纠正重试。**这是本方案性价比最高的十行代码。**

### 1.5 token 级流式打通

LLM 层其实已经完整实现了 `streamResponse` 与 `StreamEvent`（`text_delta`/`thinking_delta`/`toolcall_*`），只是 `runLoop` 没调它（`docs/architecture-design.md` 记为 GAP-001）。三处小改：

1. `llm/types.ts` 的 `CompletionParams` 加 `signal?: AbortSignal`
2. `llm/index.ts` 的 `buildOptions`（L206-215）透传 signal
3. `llm/streams/openai-completions.ts:217` 把 signal 作为 SDK 的**请求选项**而非 body 传入 —— 否则浏览器关页签后 vLLM 请求仍在跑并计费

然后 `runLoop` 增加第 5 个可选参数，按 `this.config.streaming` 分支调用 `streamResponse` 或保持 `generateResponse`：

```ts
public async runLoop(input, onProgress?, externalContext?, ctx?,
                     options?: { onEvent?: (e: StreamEvent) => void; signal?: AbortSignal })
```

下游（L407-486）完全不动 —— 它消费的是 legacy 形状，`LLMProvider` 已负责把 `AssistantMessage` 拍平成 `{content, toolCalls}`。`toLegacyResponse`（`llm/index.ts:106-128`）目前是私有的，导出即可。

> **注意 `EventStream` 只能消费一次**（`event-stream.ts:16,25,42` —— `result()` 与 `forEach()` 共用同一个 generator），不要两个都调。

### 1.6 会话与多轮

**推荐：`Map<sessionId, Context>` + 单个共享 Agent。**

- **不用「每会话一个 Agent」**：`Agent` 构造时 `enableMemory !== false` 会 `initializeMemoryHooks()`，进而构造 SQLite 的 `MemoryManager`、带 `setInterval` 的 `SessionManager`（`session-manager.ts:229`）、并创建 3 个目录。每会话一个实例 = N 个句柄 + N 个无人清理的定时器。
- **不用现有 `SessionManager`**：它存的 `{role, content}` 形状**丢掉了 `tool_calls`/`tool_call_id`**，且只把最近 5 条作为纯文本 section 注入 —— 模型看到的是失去工具调用结构的散文。

`runLoop` 已支持外部传入 `ctx`，且每次迭代都 `new ContextBuilder(context).build()` 重建，所以**持久化的 `Context.history` 就是对话本身**，零新抽象。

新增 `src/session-store.ts`，三条必须遵守的规则：

1. **`Context` 必须由 agent 构造**，不能手搓字面量 —— 否则会漏掉 `toolDescriptions`。给 `Agent` 加一个公开的 `createContext()` 包装私有 `createBaseContext()`（`agent.ts:293-302`）。
2. **fab-soc agent 设 `enableMemory: false`**。这样没有 SQLite、没有定时器、没有每请求新开的 conversation UUID、也没有 fire-and-forget 的知识抽取 LLM 调用；同时因为 `HookManagerImpl` 分发是无状态的，共享 agent 并发跑也是安全的。
3. **读时克隆、成功才提交**。`runLoop` 往 `context.history` 里 push 且无回滚。若第 3 轮 LLM 调用失败，history 会残留下「有 `tool_calls` 的 assistant 消息 + 缺失的 `role:'tool'` 消息」这种非法序列，导致**该会话后续请求永久报错**。所以：

```ts
const ctx = store.begin(sessionId);            // 浅拷贝 history
try { result = await agent.runLoop(msg, onProgress, execCtx, ctx, runOpts); store.commit(sessionId, ctx); }
catch (e) { store.abort(sessionId); throw e; }
```

4. **按「轮」而非「条」裁剪**：保留最近 12 条 `role:'user'` 起始的消息。这是唯一不会拆散 `tool_calls`/`tool` 配对的裁法。另加 `maxSessions` LRU 与 TTL 清扫（`setInterval` 记得 `.unref()`）。

### 1.7 服务端

新增 **`POST /chat/stream`**（POST 而非 `GET /execute/stream` 那种 —— `EventSource` 不能带 body、不能带 header，也没有 `AbortController`）：

```
POST /chat/stream   { "sessionId": "...", "message": "..." }
→ 200 text/event-stream
event: task_event
data: {"type":"task_start","taskId":"t-1","sessionId":"...","timestamp":1749...}
```

SSE 事件协议直接采用 `docs/architecture-design.md` §7.2 的 `TaskEvent` 判别联合。**两条独立通道汇入同一个联合类型**：

| TaskEvent | 来源 |
|---|---|
| `task_start` / `task_done` / `task_error` / `task_cancelled` | 路由层 |
| `thinking_delta` / `text_delta` | 新增的 `options.onEvent`（`StreamEvent` 桥接） |
| `tool_start` / `tool_result` | **现有的 `onProgress`**（`agent.ts:433-438, 446-461`） |

`tool_start` 必须从 `executing` 阶段的 ProgressEvent 发出（那里 `args` 已是真实对象），**不要**接 `toolcall_start` —— 那一刻参数还没解析完，且 `openai-completions.ts:267` 的 `contentIndex` 是错的（首次调用发 `-1`）。

要点：
- 走 `ConcurrencyManager`（默认 5），饱和时**在写 SSE 头之前**返回 429（`flushHeaders` 之后就发不了 JSON 状态码了）
- **`req.on('close')` → `abortController.abort()`**：现有 `/execute/stream`（`server.ts:258-327`）没有 close 处理，浏览器离开会泄漏一个占着并发槽的任务
- 响应头补 `X-Accel-Buffering: no`（现有路由漏了，过 nginx 会卡流）
- **绝不传 `taskConfig`**：`executeTask` 一旦收到 `taskConfig` 就 `updateConfig()` 原地重建共享 agent 的 `LLMProvider`（`agent.ts:665-667`），并发下互相踩。LLM 配置全部来自构造期的 `ServerConfig`，从构造上消除竞态。在 `executeTask` 与该路由各加一句 JSDoc 固化这个不变量。
- 鉴权：`ServerConfig` 加 `chatAuth: 'bearer' | 'none'`，**默认 `'bearer'` 保持现状**，fab-soc 档案设 `'none'` 并绑定 `127.0.0.1`。理由是 fab-soc-be 本身完全无鉴权、`X-Operator` 是自述值，没有登录态可挂 token；往 Vite bundle 里塞静态密钥是「看起来安全实则没有」。加一行启动告警：`chatAuth==='none'` 且 host 非回环时 `logger.warn`。
- `/health`、`/execute`、`/execute/stream` 全部语义不变。

**建议把 fab-soc 接线放进新文件 `src/fabsoc-server.ts`**（`createFabSocServer`），让 `src/server.ts` 保持通用版不动。

---

## 二、fab-soc 工具包

新增 `src/tools-fabsoc/client.ts` + `tools.ts`。

`FabSocClient`：`fetch` + `AbortSignal.timeout(8000)`；解析信封，`code !== 0` 抛 `FabSocError(code, message)` 并返回 `body.data`（不是 `body`）；**丢弃 `undefined`/空串参数**（Hertz 的 `BindAndValidate` 把空串视为「存在」，`*int32` 的 `pageSize` 会解析失败 → `40001`）；GET 遇网络错/5xx 重试一次，4xxxx 不重试；写接口带 `X-Operator`（本期不调用，为二期留）。

### 六个工具

| 工具 | 作用 |
|---|---|
| `current_time` | 返回当前 Unix **秒**。所有 fab-soc 时间字段都是 10 位秒，LLM 极易产出毫秒或 ISO 串 —— 一个确定性工具消掉一整类 bug |
| `search_asset(keyword, scope?)` | 精确查机台/外设档案。**说清「未找到」是 `code:0` 的正常结果，不是错误** |
| `suggest_assets(keyword?, scope?)` | 枚举补偿（见下）。描述里必须写明「本列表上限 8 条，且只覆盖近 7 天有告警的资产，**短列表不等于资产不存在**」 |
| `list_alerts(筛选器..., page, pageSize)` | 告警列表。注明 `eqpId` 是**模糊**匹配、`sample` 是**精确**匹配 |
| `count_alerts(筛选器...)` | 只要数字时用，比翻页便宜。种子数据有 200 条告警（=10 页），这条描述是防止模型翻 10 页算总数的关键 |
| `get_alert_detail(alertId, includeIntel?)` | 单条详情。默认截断 `rawLog`、省略体积大的情报字段 |

可选第七个：`list_knowledge`（`GET /api/knowledge`），回答「上次这个样本是怎么判的」的杀手工具。

**本期不含任何写操作**（dispose/revise）。它们不可逆、`comment` 必填、且平台的 `X-Operator` 明确是自述值（`biz/middleware/operator.go:41-56` 自己写了「在接入真实鉴权前可被伪造」）。二期设计：工具只返回**处置建议**，前端渲染成确认按钮，真正的写操作走独立的已鉴权调用。

### 必须处理的三个后端坑

1. **没有「列出全部机台/外设」接口**（已在 `biz/service/search/search.go` 确认：`loadUniverse` 虽然 `q.Equipment.Find()` 取了全部 8 行，但 `u.eqps` 只由窗口内告警行构建）。机台只能精确 `eqp_id` 命中。**实测发现**：`Suggest` 对空 keyword 做 `strings.Contains(v, "")` 恒为真，所以 `suggest?keyword=&scope=eqp` 恰好返回全部 8 个种子机台 —— 这让问题在测试期「看起来解决了」，一旦某机台近 7 天无告警就会暴露。→ 工具描述与 system prompt 必须诚实说明；**建议后端补 `GET /api/equipment`**（数据已加载，约 30 行），列为 1.5 期，在此之前前端不得宣称列表完整。
2. **`miss` 是 HTTP 200 + `code:0`**，工具层必须当正常结果。
3. **`/api/dashboard/*` 是返回非信封空 JSON 的空壳桩**，不要用；聚合走 `/api/alerts/counts`。

### 控制上下文体积

`AlertDetailResp` 是唯一会撑爆上下文的载荷。**不要 `JSON.stringify` 整个对象**，做投影：`aiReasoning`/`deviceInfo`/`processInfo`/`history` 全保留（这是有价值的部分），`log[]` 取最近 5 条，`rawLog` 截断到 2000 字符，`threatIntel`/`webIntel` 仅在 `includeIntel=true` 时保留且每字段截断 500 字符。工具包装层再统一套 **6000 字符硬上限**（≈1500 token）。

工具结果返回**紧凑 JSON 而非散文** —— 模型读 JSON 可靠，而且服务端可以顺手把同一份结构化对象转发给浏览器渲染成卡片，而不是一坨文本。

---

## 三、前端改造（fab-soc-fe）

`/search` 保留路由与目录，顶部保留现有 `SearchBar` + 结果卡片区，下方新增对话框。

新增组件（`src/pages/Search/`）：`ChatTranscript.tsx`（滚动容器 + 自动滚底）、`ChatBubble.tsx`、`ToolCallTrace.tsx`（可折叠的工具调用卡片：运行中转圈 + 工具名 + 参数，完成后显示结果摘要）、`ChatComposer.tsx`（`Enter` 发送 / `Shift+Enter` 换行 + 停止按钮）。

**复用现有资产**：`GlassCard` 包容器；`import type` 复用 `src/types/search.ts` 的 `EqpProfile`/`DeviceProfile`，`search_asset` 的返回**直接喂给现有的 `EqpProfileCard`/`DeviceProfileCard`**（它们接受的正是这套形状）—— 这是实打实的沉没成本复用。

### 流式客户端 `src/utils/chatStream.ts`

**必须绕开 `src/utils/request.ts`**：它的拦截器会解包 `{code,data,message}`、`timeout: 10000` 会掐断任何超过 10 秒的流、且挂着 mock adapter。**也不能用 `EventSource`**（只支持 GET、不能带 body）。用原生 `fetch` + `response.body.getReader()`。

SSE 解析的四个易错点预先规避：缓冲区拼接 + 按 `\n\n` 切帧、先把 `\r\n` 归一化为 `\n`、同一帧内**多条 `data:` 行要用 `\n` 拼接**（JSON 可能被拆行）、每帧 `JSON.parse` 单独 try/catch（解析失败跳过该帧而非整条流崩掉）。

这也天然可测：喂一个由录像 fixture 构造的 `ReadableStream`，断言产出的 `TaskEvent[]`。

### 状态与 sessionId

`messages`/`status` 用 `index.tsx` 局部 `useState`，**不建 zustand store**（此处刻意偏离项目「每业务页一个 store」的约定）：对话记录是随挂载存亡的，store 会比 `AbortController` 活得久，导致路由切走后卡在「streaming」状态无法清除。在 PR 描述里说明这个偏离。

`sessionId` 用 `sessionStorage` 存 `crypto.randomUUID()`。

### Markdown 与 XSS

按你的选择正文走 Markdown：引入 `react-markdown` + `remark-gfm`，**且必须配 sanitizer**。

> ⚠️ 这不是常规的防御性提醒：工具结果里包含 `rawLog` —— **来自可能已失陷机器的日志内容**，属于典型不可信输入；而 LLM 输出本身也不可信。把二者渲染成 HTML 直接构成 XSS 面。务必用 `rehype-sanitize` 之类白名单过滤，**禁止 `dangerouslySetInnerHTML` 裸渲染**。若后续发现维护成本过高，降级为纯文本 + 结构化卡片是更安全的选项（现有 `.profile-ai-summary` 就是 `pre-wrap` 纯文本）。

工具调用结果优先渲染成**结构化卡片**（档案卡片 / 告警表格 / `Descriptions`），而不是 Markdown 表格 —— 结构化渲染既安全又更好读。

### Vite 代理

`vite.config.ts` 增加一条，`/api` 不动：

```ts
'/agent': { target: 'http://127.0.0.1:3001', changeOrigin: true,
            rewrite: p => p.replace(/^\/agent/, '') }
```

同源走后端代理 → sidecar 无需处理 CORS。sidecar 端口选 **3001**（3000 是 miniclaw 默认、8889 是 Hertz，避免混淆）。

> 注意 `fetch` 会**绕过 axios-mock-adapter**，所以 `/dashboard` 还在 mock 时对话框已直连真实 sidecar。这是预期行为，但在 `chatStream.ts` 里留个注释，否则看起来像不一致。

### 前端约束清单（来自 `.claude/CLAUDE.md`）

`verbatimModuleSyntax` → 类型导入一律 `import type`；`erasableSyntaxOnly` → **不能用 `enum`**，`TaskEvent` 用字符串字面量判别联合；React Compiler 已启用 → **不要手写 `memo`/`useMemo`/`useCallback`**；`react-hooks/set-state-in-effect` → 自动滚底用 `ref` + effect 里调 `scrollTo`（DOM 变更，非 setState）；**禁止十六进制颜色**，用 `var(--color-*)` token。

---

## 四、配置

**LLM 端点：零代码改动**，只需 `miniclaw.json` 加一个 `customProviders` 条目。四个已核实的坑：

1. `models` **必须非空且填准确的 vLLM model id** —— 否则 `custom.ts:69-80` 会合成一个名为 `<id>-model` 的占位模型，vLLM 直接 404
2. **不需要 API key**：`openai-completions.ts:160` 在无 key 时回退 `'dummy-key'`，vLLM 忽略之
3. provider id 必须**同时**出现在 `defaultProvider`/`providers` 和 `customProviders` 里
4. **显式设 `temperature: 0.1`** —— 默认是 `0.7`，对 32B 模型的工具调用可靠性不利

**fab-soc 配置**：扩展 `src/llm/config.ts` 的 `MiniclawConfig`（不要另起第二个读同一文件的加载器），新增 `resolveFabSocConfig()`，优先级沿用现有的 调用参数 > 环境变量 > `miniclaw.json` > 默认值：`FAB_SOC_BASE_URL`（默认 `http://127.0.0.1:8889`）、`FAB_SOC_OPERATOR`（默认 `soc-admin`，与后端 `defaultOperator` 对齐）。同步补进 `.env.example`。

---

## 五、风险与实施顺序

### 最高风险：内网模型的工具调用能力未被验证

六个工具全部依赖它。更麻烦的是 `openai-completions.ts:309-317` 在遇到「不支持 tools」错误时会**静默回退**到无工具流 —— 症状是一个礼貌地拒绝查任何东西的助手，且**日志里没有任何错误**。所以**第 3 个检查点必须先用真实端点做探针**，几分钟就能定性：如果模型不能可靠产出 tool call，需要换模型而不是加代码。

### 实施顺序（每步都有可验证的出口）

| # | 内容 | 验证出口 |
|---|---|---|
| **0** | **构建修复**（无新功能） | `npm run build` 后 `node dist/cli.js providers` 能跑；`grep -r '@src/' dist/*.js` 为空；`npx tsc --noEmit` 为 0 |
| **1** | 抽出 `ToolRegistry`，**行为不变** | `npx jest test/agent test/core` 全绿；`git diff --stat src/tools.ts` **为空**；新增 `test/tools/registry.test.ts` 断言 `registry.toSchema()` 与原 `tools` 数组深度相等 —— 这条测试证明 CLI 工具面逐字节未变，是全案最有价值的一条 |
| **2** | 修复 L419 + fab-soc 工具包（**不需要 LLM，也不需要后端**） | 对 Node `http` 桩跑 `test/tools/fabsoc.test.ts`：信封解包、`code!==0` 抛错、空参数丢弃、`miss` 不是错误、6000 字符截断全部通过。再指向真实后端 curl 一遍 |
| **3** | 流式打通 + **探针** | 用一个两工具的临时脚本对**真实 vLLM** 打印事件流 —— 这一步定性「模型到底会不会调工具」。同时确认非流式路径与 `test/agent` 未受影响 |
| **4** | SessionStore + `/chat/stream` 路由 | `curl -N -X POST localhost:3001/chat/stream -d '{"sessionId":"s1","message":"ET-101 现在什么情况"}'` 能看到 `text_delta` 与 `tool_start`/`tool_result` 交错；**再用同一 `s1` 追问一句依赖上文的**（「那台机台的负责人是谁」），从日志确认第二次请求的 message 数组含第一轮 —— 这是多轮的决定性证明 |
| **5** | 前端页面 + 代理 | `npx tsc --noEmit -p tsconfig.app.json` 与 `npm run lint` 干净（项目定义的 DoD），再起 dev server 实际点一遍 |
| **6** | 部署 | 确认 `tsc-alias` 是 devDependency（生产安装需在有 devDeps 的阶段构建）；写 system prompt；验证 `chatAuth` 告警生效 |

### 分层验证矩阵

| 无需任何依赖 | `tsc --noEmit`；构建产物无别名残留；registry 奇偶校验测试；SSE 解析器对录像 fixture |
| 桩 HTTP 服务（无需 fab-soc-be） | `FabSocClient` 的信封/错误码/空参数/超时/重试/投影 |
| 桩 LLM 服务（无需真实模型） | **整条流式链路**：发 `data: {"choices":[{"delta":{"content":"…"}}]}` 帧 → 一个 `tool_calls` 帧 → `[DONE]`，断言 `TaskEvent` 序列与工具确实被执行。**再发一个畸形的 `arguments` 片段**，验证 1.4 的加固生效。这是全案杠杆率最高的测试资产 —— 它让所有 agent 侧开发与内网模型的可用性解耦 |
| fab-soc-be 运行，无 LLM | 每个工具的直接 node 脚本，与同端点的 `curl` 结果对拍 |

建议建 `test/fixtures/` 存放录制的 fab-soc 响应（每个端点一份，含一个 `miss` 样本），让工具测试永不依赖活数据库。

---

## 六、关键文件清单

**miniclaw**
- `src/tool-registry.ts`（新）—— 工具插拔接缝
- `src/agent.ts` —— L21-22/167/180/297/379/419/444 接线、`streaming` 分支、L419 加固
- `src/tools-fabsoc/{client,tools}.ts`（新）+ `test/tools/fabsoc.test.ts`（新）
- `src/session-store.ts`（新）、`src/fabsoc-server.ts`（新）
- `src/llm/index.ts` —— 导出 `toLegacyResponse`、`buildOptions` 加 signal
- `src/llm/types.ts`、`src/llm/streams/openai-completions.ts` —— signal 透传
- `src/prompt.ts` —— 放宽 `extractToolDescriptions` 签名
- `package.json` —— `build` 接 `tsc-alias`

**fab-soc-fe**
- `src/pages/Search/index.tsx`（重写）+ 4 个新组件
- `src/utils/chatStream.ts`（新）、`src/types/chat.ts`（新）
- `vite.config.ts` —— `/agent` 代理

**fab-soc-be**：本期零改动（1.5 期建议补 `GET /api/equipment`）

---

## 七、二期候选

会话持久化（复用 miniclaw 的 SQLite memory 层）、多用户与真实鉴权、处置类写工具（带前端确认）、后端 `GET /api/equipment`、TUI 界面、`dashboard` 桩接口补齐。
