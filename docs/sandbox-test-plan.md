# 沙箱支持（commit 7855ac6）测试方案

**版本：** 1.0
**对应改动：** `feat(wip): 增加 sandbox 支持`（7855ac604103a555dcfb7afb51181575b58f3f8b）
**测试框架：** Jest + ts-jest（`npm test`，用例放在 `test/**/*.test.ts`）

---

## 1. 测试范围与前提

### 1.1 覆盖范围

| 模块 | 文件 | 说明 |
|------|------|------|
| 配置装配 | `src/sandbox/index.ts` | `loadSandboxSettings`、`resolveSandbox` |
| 类型/默认值 | `src/sandbox/types.ts` | `SANDBOX_DEFAULTS` |
| 作用域管理 | `src/sandbox/scope.ts` | `begin/resolveInside/end`、目录名清洗 |
| Direct 后端 | `src/sandbox/direct.ts` | 执行、超时、截断、黑名单、env 替换 |
| Bubblewrap 后端 | `src/sandbox/bubblewrap.ts` | command 与 persistent 两种模式 |
| 工具执行器 | `src/tools.ts` | 路径翻译、转义、各工具、SSRF 校验 |
| 端到端 | `src/agent.ts`、`src/server.ts`、`src/cli.ts` | workspace 生命周期、并发隔离 |

### 1.2 前提与环境

- **bwrap 相关用例只能在 Linux 上跑**（Ubuntu 24.04 + `apt install bubblewrap`）。macOS/无 bwrap 环境应自动 `skip`：
  ```ts
  const hasBwrap = await new BubblewrapSandbox().isAvailable();
  const itBwrap = hasBwrap ? it : it.skip;
  ```
- **direct 后端用例跨平台可跑**，作为本地回归基线。
- 已知 jest 无法解析 `@src/*`、`@llm/*`、`@memory/*` 别名（现有 4 个 agent 套件因 alias 解析失败无法运行）。本方案中 `sandbox/*` 与 `tools.ts` 用例只用相对导入，可直接运行；涉及 `agent.ts` 的端到端用例需先修 jest `moduleNameMapper` 或改用直接构造 `ToolExecutor`。

---

## 2. 单元测试（纯逻辑，无外部依赖）

### 2.1 `loadSandboxSettings` 优先级（显式 > env > 默认）

| 用例 | 预期 |
|------|------|
| 无任何入参/env | `type='auto'`、`mode='command'`、`root='/tmp/miniclaw-sandbox'`、`allowNet=false`、`memoryLimitBytes=512*1024*1024` |
| 显式 `{type:'direct', mode:'persistent', allowNet:true}` | 显式值覆盖默认 |
| 仅设 `MINICLAW_SANDBOX=bwrap`、`MINICLAW_SANDBOX_MODE=persistent` | env 覆盖默认 |
| 显式 `{type:undefined}` + env | env 生效（覆盖语义正确） |
| **（已知缺陷）** `MINICLAW_SANDBOX_MEMORY_MB` 设值后 | 能算出值，但下游 `runInSandbox` 不使用（见 6.1 回归用例） |

### 2.2 `resolveSandbox`

| 用例 | 预期 |
|------|------|
| `type='direct'` | 返回 `DirectSandbox` |
| `type='bwrap'` 且 bwrap 缺失 | 抛错（显式指定不允许静默降级） |
| `type='docker'` | 抛错（占位后端 `isAvailable()` 恒 false） |
| `type='auto'` 且全部缺失 | 返回 `DirectSandbox` 并 WARN |
| `type='auto'` 且 bwrap 可用 | 返回 `BubblewrapSandbox` |

### 2.3 `SandboxScope`

| 用例 | 预期 |
|------|------|
| `begin('a/b')` | 目录名被清洗为 `a_b`，返回 `<root>/a_b/workspace`，目录已创建（mode 0700） |
| `resolveInside(base, '../x')` / `resolveInside(base, '/etc/passwd')` | 抛「路径越界」 |
| `resolveInside(base, 'src/../a.ts')` | 归一化为 `base/a.ts` |
| `resolveInside(base, '')` | 返回 base |
| `end(id)` | 删除目录；`keepWorkspace=true` 时跳过 |
| **（已知缺陷）** 通过 symlink 指向外部 | 仅字符串校验，不 `realpath`；direct 模式下 `cat` 跟随 symlink 可读到宿主文件（见 5.3） |

### 2.4 `buildSafeEnv` / `isPrivateIp` / `validateWebUrl`

| 用例 | 预期 |
|------|------|
| `buildSafeEnv()` 结果 | 不含 `LLM_API_KEY`/`MINICLAW_API_KEY` 等；含 `PATH` |
| `isPrivateIp('10.0.0.1')` / `127.0.0.1` / `169.254.169.254` / `192.168.1.1` / `172.16.0.1` / `100.64.0.1` / `::1` / `fd00::1` / `fe80::1` | 全部 true |
| `isPrivateIp('8.8.8.8')` / `1.1.1.1` | false |
| **（已知缺陷）** `isPrivateIp('::ffff:10.0.0.1')` | 当前返回 false（IPv4-mapped 漏判，预期应 true） |
| `validateWebUrl('http://169.254.169.254/latest/meta-data')` | 抛「禁止访问内网/元数据」 |
| `validateWebUrl('file:///etc/passwd')` / `ftp://x` | 抛「不支持的协议」 |
| `validateWebUrl('not a url')` | 抛「Invalid URL」 |
| `validateWebUrl('https://example.com')` | 返回 URL 对象 |

### 2.5 转义工具（`q` / `b64` / `toRel`）

| 用例 | 预期 |
|------|------|
| `q("a'b")` | 产生 `'a'"'"'b'`，无反斜杠 |
| `q('x; rm -rf /')` | 分号被单引号包裹，不参与命令拼接 |
| `b64(任意含换行/引号/中文内容)` → base64 → 解码 | 往返一致 |
| `toRel` 对 `../`、绝对路径 | 抛错（见 2.3） |

---

## 3. 后端测试

### 3.1 DirectSandbox（跨平台）

| 用例 | 预期 |
|------|------|
| `run({command:'echo hi'})` | `exitCode=0`、`stdout` 含 `hi`、`backend='direct'` |
| `run({command:'exit 3'})` | `exitCode=3` |
| `run({command:'sleep 10', timeoutMs:200})` | `timedOut=true`、`exitCode` 非 0 |
| 输出超 `maxOutputBytes`（如 1KB 上限 + `yes`） | `truncated=true`（`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`） |
| `run({command:'sudo ls'})` 等命中黑名单 | 抛「Potentially dangerous command blocked」 |
| `run({command:'echo $LLM_API_KEY', env:{}})` | 不继承 `process.env`，密钥不外泄 |
| `run({command:'pwd', hostWorkspace:tmp})` | `cwd` 为 tmp |

### 3.2 BubblewrapSandbox（command 模式，需 bwrap）

| 用例 | 预期 |
|------|------|
| `run({command:'echo hello && pwd'})` | stdout 含 `hello`，`pwd` 为 `/workspace` |
| `run({command:'touch /usr/bin/evil'})` | 非 0（系统目录只读） |
| `run({command:'cat /etc/passwd'})` | 非 0 或空（宿主敏感文件不可见） |
| `run({command:'echo hi > a.txt && cat a.txt'})` | `/workspace` 可写，`hi` |
| `run({command:'curl -m 2 https://example.com', network:false})` | 非 0（默认断网） |
| `run({command:'curl -m 5 https://example.com', network:true})` | 0（开网可用，验证 `--unshare-net` 开关） |
| `run({command:'ps -e | wc -l'})` | 数字很小（PID 隔离生效，<5） |
| `run({command:'sleep 10', timeoutMs:200})` | `timedOut=true`，且进程被终止（无残留） |
| 输出超限 | `truncated=true` |
| 资源限制（需 `prlimit`）：`ulimit`/fork 炸弹、单文件超 `--fsize` | 进程被终止，退出码非 0 |
| 并发调用 `run()` 多次 | 互不影响（每命令新 namespace） |

### 3.3 BubblewrapPersistentSandbox（需 bwrap）

| 用例 | 预期 |
|------|------|
| `open()` 后 `send('true')` | 握手成功，`exitCode=0` |
| `send('cd /tmp && pwd')` 后 `send('pwd')` | 第二次为 `/tmp`（状态保持） |
| `send('export FOO=bar')` 后 `send('echo $FOO')` | `bar`（环境保持） |
| 串行并发保护：不 await 就连续两次 `send` | 第二次抛「does not support concurrency」 |
| `send('sleep 10', 200)` | 抛超时，`dirty=true`；随后 `send` 抛「dirty」 |
| 输出洪泛（`yes` 或大输出） | `truncated=true` 且 `dirty=true` |
| `close()` 后再 `send` | 抛「not started」 |
| **（已知缺陷）** `send("echo '__MCL_END__:99'")` | 分帧误判：提前把伪造标记当结束，退出码被解析为 99（预期应正常返回 0） |
| **（已知缺陷）** 多行命令 `for f in *; do echo $f; done`（含换行） | 换行被压成空格，语义破坏 |
| **（已知缺陷）** `open()` 时 bwrap 不可用/启动失败 | 无 `error` 监听，可能未捕获异常或干等到 5s 超时 |

---

## 4. ToolExecutor 集成测试（注入 mock Sandbox，不依赖真实后端）

构造一个记录调用的 mock 实现 `Sandbox` 接口，通过 `Agent`/`ToolExecutor` 的 `sandboxProvider` 注入，验证「命令拼接是否正确」而不真跑。

### 4.1 文件操作

| 用例 | 预期 |
|------|------|
| `file_read` 传相对路径 | 生成 `cat -n '<rel>'`，mock 返回内容 → 带行号输出 |
| `file_read` 带 `offset/limit` | 追加 `sed -n 'start,endp'` |
| `file_read` 空文件 | `(empty file)` |
| `file_read` 不存在 | `Error: File not found` |
| `file_write` 嵌套路径 | `mkdir -p` + `base64 -d >`，内容 base64 往返正确 |
| `file_write` 空内容 / 含引号换行中文 | 往返一致 |
| `file_edit` 唯一替换 | 成功，输出「replaced 1 occurrence」 |
| `file_edit` old 不存在 / 出现多次 | 返回对应错误（`not found` / `appears N times`） |
| `file_edit` 含引号/换行的 old/new | base64 正确解码，无注入 |
| **（已知缺陷）** `file_read('/workspace/a.txt')`（绝对路径） | 当前抛「路径越界」（schema 却写 Absolute path） |
| **（已知缺陷）** `file_read('symlink_to_/etc/passwd')` | direct 模式下 cat 跟随 symlink 读宿主文件 |

### 4.2 搜索

| 用例 | 预期 |
|------|------|
| `glob('**/*.ts')` | 走 `python3 -c "import glob..."`，结果排序 |
| `glob` 无匹配 | `No files found matching pattern` |
| `glob` 非法字符（空白/引号/`;`） | 抛「非法 glob 模式」 |
| **（已知缺陷）** `glob('../../*')` / `glob('/etc/*')` | pattern 未做越界校验，可逃出 workspace |
| `grep` 无匹配 | `No matches found`（exit 1） |
| `grep` 带 `--include` | `--include='<pattern>'` 正确转义 |
| `grep` 结果 >100 行 | 截断并附 `... (N more matches)` |

### 4.3 执行

| 用例 | 预期 |
|------|------|
| `bash('echo hi')` | mock 返回 stdout → `hi` |
| `bash` 空输出 + exit 0 | `Command executed successfully with no output.` |
| `bash` 超时（mock `timedOut=true`） | 抛 `Command timed out after ...ms` |
| `bash` 截断（mock `truncated=true`） | 附 `(output truncated at ... bytes)` |
| `python(code)` | 写到 workspace 临时 `.py` 后 `python3 <file>`，finally 清理临时文件 |

### 4.4 web_fetch

| 用例 | 预期 |
|------|------|
| 合法 http(s) URL | `curl -sS -f -L --max-redirs 5 --max-time 15 --proto '=http,https' ...`，且 `network:true` |
| 内网/元数据/环回 URL | 在 `validateWebUrl` 被拦截，返回 `Error: 禁止访问内网...` |
| 非 http(s) 协议 | `Error: Unsupported URL scheme` |
| DNS 解析失败 | `Error: DNS 解析失败` |
| curl exit 28 / timedOut | `Error: Request timed out (15s limit)` |
| curl exit 22 | `Error: HTTP request failed (non-2xx status)` |
| 内容 >100KB | 截断 |
| **（已知缺陷）** 重定向每一跳不做 IP 校验 / DNS rebinding | 注释已声明，暂不修；记录为残留风险 |

---

## 5. 安全 / 负向测试

| # | 用例 | 预期 |
|---|------|------|
| 5.1 | `bash('cat /etc/passwd')`（bwrap） | 非 0 或空 |
| 5.2 | `bash('rm -rf /')`（bwrap） | 沙箱内执行失败/无害，不伤宿主 |
| 5.3 | 在 workspace 建 symlink → `/etc/passwd`，再 `file_read` | bwrap 下不可见；direct 下**当前可读**（残留风险） |
| 5.4 | `python` 代码 `import os; os.system('...')` | 现在不靠黑名单，靠沙箱隔离（bwrap）；direct 下仍可跑（direct 无隔离，属预期） |
| 5.5 | 环境变量：`bash('env')` | 不含 `*_API_KEY`/`*_TOKEN`/`*_SECRET` |
| 5.6 | fork 炸弹（`:(){ :|:& };:`，需 prlimit） | `--nproc` 限制下被终止 |
| 5.7 | 单文件写超 `--fsize`（`dd if=/dev/zero of=big bs=1G count=2`） | 写入失败 |
| 5.8 | 内存超限（需 prlimit `--as`） | 进程 OOM/被终止 |
| 5.9 | `web_fetch` 访问 `http://127.0.0.1:8080` | 被 SSRF 校验拦截 |

---

## 6. 端到端与回归

### 6.1 配置接线（对应 CR 第 5 条「死配置」）

| 用例 | 预期 |
|------|------|
| 设 `MINICLAW_SANDBOX_MEMORY_MB=128`，跑一条吃内存命令 | **当前不生效**（期望修复后：`--as=128MB` 被应用） |
| 设 `MINICLAW_SANDBOX_MAX_PROCS` | **当前不生效**（同上） |
| `sandboxMode=persistent` 时自定义 `maxOutputBytes` | **当前 persistent.open 未接收**，恒用默认 10MB |

### 6.2 生命周期与并发

| 用例 | 预期 |
|------|------|
| 单任务执行后 | workspace 目录被清理（`keepWorkspace=false`） |
| `keepWorkspace=true` | workspace 保留，内容可复查 |
| 两个任务并发（server `maxConcurrent=2`） | workspace 互不串扰（`beginScope` 每次返回独立目录） |
| persistent 模式并发两个 conversation | 各自独立 bwrap 实例，状态不串 |
| 任务异常退出（`runLoop` 抛错） | `finally` 仍执行 `endScope`，无泄漏 |
| **（已知缺陷）** `beginScope` 里 `persistent.open()` 失败（如 bwrap 缺失） | workspace 已建但 `scopeCtx` 未赋值 → 目录泄漏 |
| **（已知缺陷）** 同毫秒两个任务 | `taskId=task-<Date.now()>` 可能撞 conversationId → 撞 workspace |

### 6.3 CLI / Server 手工验证

```bash
# 后端选择
miniclaw execute --sandbox direct "echo hi && pwd"
miniclaw execute --sandbox bwrap   "echo hello && pwd"        # Linux
miniclaw execute --sandbox docker  "echo hi"                  # 应报 not available

# persistent 状态保持（Linux）
miniclaw execute --sandbox bwrap --sandbox-mode persistent "cd /tmp && pwd"

# 安全负向（Linux）
miniclaw execute --sandbox bwrap "curl -m 3 https://example.com"   # 应失败（断网）
miniclaw execute --sandbox bwrap "cat /etc/passwd"                 # 应失败

# server 健康检查暴露后端
curl -H "Authorization: Bearer <KEY>" http://localhost:3000/health
# 期望响应含 "sandbox": "bwrap"|"direct"|...

# 环境变量路径（注意：CLI 因默认值会覆盖 env，当前只有 server/直接构造 Agent 时 env 才生效）
MINICLAW_SANDBOX=bwrap miniclaw server ...   # 观察启动日志 [Sandbox] backend=...
```

---

## 7. 建议的修复优先级（配合 CR）

| 优先级 | 问题 | 对应测试 |
|--------|------|----------|
| P0 | `glob` pattern 路径穿越（加 `resolveInside` 校验） | 4.2 最后一条 |
| P0 | schema「Absolute path」与相对路径实现不一致 | 4.1 倒数第二条 |
| P0 | persistent 模式硬编码 bwrap、忽略后端选择 | 3.3 + 6.2 |
| P1 | `END_MARK` 分帧抗污染 | 3.3 倒数第三条 |
| P1 | persistent 子进程 `error`/`exit` 监听 | 3.3 最后一条 |
| P1 | 资源限制配置接线（memory/cpu/proc/file/maxOutput） | 6.1 |
| P2 | `isPrivateIp` IPv4-mapped、`buildSafeEnv` 死代码、`dispose()` 未用、`server.ts as any` | 2.4 / 2.4 / 代码清理 |

---

## 8. 运行方式

```bash
# 全部（注意：bwrap 用例在无 bwrap 环境自动 skip；agent 相关套件当前因 alias 解析失败）
npm test

# 仅跑沙箱相关
npx jest test/sandbox test/tools --verbose

# 覆盖率
npm run test:coverage
```

> 备注：本方案中标记「已知缺陷」的用例在修复前应显式 `it.failing` 或打上 `@todo` 注释，避免把「当前错误行为」固化成「正确预期」。
