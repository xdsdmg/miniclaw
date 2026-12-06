# Miniclaw 命令执行沙箱设计文档

**版本：** 1.0  
**日期：** 2026-03-27  
**状态：** Draft  
**目标读者：** Miniclaw 核心开发者、部署运维人员  
**关联代码：** `src/tools.ts`、`src/agent.ts`、`src/cli.ts`、`src/server.ts`

---

## 目录

1. [背景与现状](#1-背景与现状)
2. [行业调研](#2-行业调研)
3. [设计目标与非目标](#3-设计目标与非目标)
4. [总体架构](#4-总体架构)
5. [沙箱抽象层](#5-沙箱抽象层)
6. [Bubblewrap 后端](#6-bubblewrap-后端)
7. [资源限制](#7-资源限制)
8. [与现有代码集成](#8-与现有代码集成)
9. [代码实现方案](#9-代码实现方案)
10. [配置与 CLI](#10-配置与-cli)
11. [远程部署](#11-远程部署)
12. [安全模型与威胁分析](#12-安全模型与威胁分析)
13. [实施路线](#13-实施路线)
14. [测试策略](#14-测试策略)
15. [风险与待决事项](#15-风险与待决事项)
16. [附录](#16-附录)

---

## 1. 背景与现状

### 1.1 现状

Miniclaw 通过 `src/tools.ts` 中的 `ToolExecutor` 执行工具调用。`bash` 与 `python` 目前以宿主进程权限直接执行：

```ts
// src/tools.ts（现状）
const { stdout, stderr } = await execAsync(command, {
  timeout: 30000,
  maxBuffer: 1024 * 1024 * 10,
});
```

现有防护仅限：

| 机制 | 位置 | 局限 |
|------|------|------|
| 危险命令正则黑名单 | `isDangerousCommand()` | 可被 `$(...)`、变量拼接、编码、别名等绕过 |
| 危险 Python 模式 | `isDangerousPythonCode()` | 同上，且无法拦截标准库间接调用 |
| 30s 超时 | `execAsync({ timeout })` | 仅限制时长 |
| 10MB 输出上限 | `execAsync({ maxBuffer })` | 仅限制输出缓冲 |

### 1.2 问题清单

1. **无文件系统隔离**：可读写宿主任意路径，读取 `/etc/passwd`、SSH 私钥、`.env` 中的 API Key。
2. **无网络隔离**：可自由外联，存在数据外传与 SSRF 风险。
3. **无资源限制**：单条命令可耗尽 CPU/内存。
4. **无进程隔离**：可 fork 炸弹、kill 其他进程、残留后台进程。
5. **文件工具无约束**：`file_read` / `file_write` / `file_edit` 直接操作宿主文件系统，无路径白名单。
6. **黑名单不可穷尽**：本质是“列举恶意”，无法靠补充正则根治。

### 1.3 部署前提

| 项 | 值 |
|----|-----|
| 操作系统 | Ubuntu 24.04 LTS（Debian 系，内核 5.15+） |
| 硬件 | 2 核 CPU / 2GB 内存 |
| 形态 | 远程 HTTP 服务（`miniclaw server`） |
| 威胁模型 | 模型生成命令可能因幻觉、提示注入而越界或恶意 |

> Ubuntu 24.04 官方仓库已收录 `bubblewrap`，`apt install bubblewrap` 即可安装。当前环境 `unshare --user` 可用，满足非特权运行条件。

---

## 2. 行业调研

### 2.1 隔离方案分层

| 层级 | 方案 | 隔离能力 | 启动开销 | 常驻内存 | 典型使用者 |
|------|------|----------|----------|----------|-----------|
| 进程内 | `node:vm` / `isolated-vm` | 仅隔离 JS 运行时，不隔离系统调用、进程、网络 | 极低 | 极低 | JS 代码执行类服务 |
| 系统级 | **bubblewrap (bwrap)** | namespace 隔离文件系统 / 网络 / PID / IPC | 毫秒级 | ≈0 | Claude Code、OpenAI Codex CLI、Flatpak |
| 系统级 | Firejail | 同上 + rlimit，SUID 二进制 | 毫秒级 | ≈0 | 桌面应用隔离 |
| 容器级 | **Docker / Podman** | 完整容器：FS、网络、PID、cgroup | 秒级 | daemon 100–200MB | OpenHands、AutoGPT、Goose、Daytona |
| 微虚拟机 | Firecracker / gVisor | 硬件虚拟化 / 用户态内核 | ~150ms | 数十 MB | e2b、Modal、OpenAI Codex 服务端 |

### 2.2 主流 AI Agent 产品实现

| 产品 | 隔离方式 | 默认网络 | 说明 |
|------|----------|----------|------|
| **Claude Code** | Linux: bubblewrap；macOS: seatbelt | 默认禁止 | 只读系统 + 仅工作目录可写，需网络时弹窗审批 |
| **OpenAI Codex CLI** | bubblewrap + seccomp + Landlock；macOS: seatbelt | 默认禁止 | 可插拔 sandbox runtime 接口 |
| **OpenHands / AutoGPT / Goose** | Docker 容器（每会话一个） | 可配置 | 挂载工作目录 + cgroup 限制 |
| **e2b / Modal / Runloop** | Firecracker microVM（云端） | 可配置 | 最强隔离，依赖外部服务 |
| **Pi Code Agent** | 无内置沙箱 | 无限制 | 依赖外部容器或工具级隔离扩展 |

> **结论**：本地单机低配场景下，**bubblewrap 是“隔离强度 / 开销”比最优的选择**，已被 Claude Code、Codex CLI 等生产级产品验证。

---

## 3. 设计目标与非目标

### 3.1 设计目标

1. **可插拔**：沙箱抽象为接口，后端可替换（bwrap / docker / direct），不改变上层工具语义。
2. **默认安全**：默认断网、只读文件系统、仅工作目录可写。
3. **低开销**：2C2G 机器上单任务常驻内存 ≤512MB，启动毫秒级。
4. **向后兼容**：未配置沙箱时行为与现状一致（`direct` 后端）。
5. **纵深防御**：内核隔离（bwrap）+ 资源限制（cgroup/prlimit）+ 应用兜底（超时、黑名单、输出上限）。
6. **可观测**：退出码、是否超时、是否被拦截纳入 `onProgress` 事件与日志。

### 3.2 非目标

- 不做多租户强隔离（该场景应上 Firecracker / 独立容器）。
- 不实现云端沙箱（e2b 等外部服务）。
- 本期不改造 `web_search` / `web_fetch` 的网络策略。
- 本期仅支持 Linux，不实现 macOS / Windows 后端。

---

## 4. 总体架构

### 4.1 三层防御

```mermaid
graph TB
    subgraph OUTER["外层：systemd cgroup（整机兜底）"]
        direction TB
        S1["miniclaw.service<br/>MemoryMax=1.5G · CPUQuota=200%<br/>User=miniclaw · NoNewPrivileges"]
        subgraph MID["中层：bubblewrap（每命令重建 namespace）"]
            direction TB
            S2["FS：系统只读 + 仅 workspace 可写<br/>网络：--unshare-net 断网<br/>进程：--unshare-pid · --die-with-parent<br/>权限：--cap-drop ALL"]
            subgraph INNER["内层：应用兜底"]
                direction TB
                S3["30s 超时 · 10MB 输出上限<br/>prlimit 内存/进程数<br/>危险模式黑名单 · env 白名单"]
            end
        end
    end

    S1 --> S2 --> S3
```

**职责划分：**

| 层 | 负责 | 不负责 |
|----|------|--------|
| 外层（cgroup） | 整机资源不被单个服务拖垮 | 单命令隔离 |
| 中层（bwrap） | 文件 / 网络 / 进程 / 权限隔离 | **内存与 CPU 限制** |
| 内层（应用） | 时长、输出量、进程级 rlimit、快速拦截 | 内核级隔离 |

> **bwrap 只做 namespace 隔离，不提供内存/CPU 配额。** 资源限制必须由 cgroup 或 `prlimit` 承担。

> **隔离粒度**：namespace 每条命令重建，`/workspace` 文件按 conversation 持久化。

### 4.2 组件关系

```mermaid
graph LR
    CLI["cli.ts<br/>--sandbox 选项"] --> AGENT
    SRV["server.ts<br/>ServerConfig"] --> AGENT
    AGENT["Agent<br/>src/agent.ts"] -->|"注入 sandbox"| TE["ToolExecutor<br/>src/tools.ts"]
    AGENT --> RESOLVER["resolveSandbox()<br/>src/sandbox/index.ts"]
    RESOLVER --> BW["BubblewrapSandbox"]
    RESOLVER --> DK["DockerSandbox"]
    RESOLVER --> DR["DirectSandbox"]
    TE -->|"bash / python / file_* / glob / grep"| SB["Sandbox 接口"]
    SB --> BW
    SB --> DK
    SB --> DR
    TE -->|"web_*"| NET["宿主网络<br/>（本期不变）"]
```

---

## 5. 沙箱抽象层

### 5.1 类型定义

```ts
// src/sandbox/types.ts

/** 单次沙箱执行请求 */
export interface SandboxRunOptions {
  /** 要执行的 shell 命令 */
  command: string;
  /** 宿主侧 workspace 绝对路径，后端将其挂载到沙箱内 /workspace */
  hostWorkspace?: string;
  /** 只读挂载的宿主路径 */
  readOnlyMounts?: Array<{ host: string; guest: string }>;
  /** 环境变量白名单（已过滤敏感变量） */
  env?: Record<string, string>;
  /** 超时（毫秒），默认 30000 */
  timeoutMs?: number;
  /** 输出截断上限（字节），默认 10MB */
  maxOutputBytes?: number;
  /** 是否允许网络，默认 false */
  network?: boolean;
  /** 内存上限（字节），默认 512MB */
  memoryLimitBytes?: number;
  /** CPU 配额百分比，默认 100 */
  cpuQuotaPercent?: number;
  /** 最大进程数，默认 64 */
  maxProcesses?: number;
}

/** 沙箱执行结果 */
export interface SandboxResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** 输出是否因超过 maxOutputBytes 被截断 */
  truncated: boolean;
  /** 实际使用的后端名 */
  backend: string;
}

/** 沙箱后端接口 */
export interface Sandbox {
  readonly name: string;
  /** 当前环境是否可用 */
  isAvailable(): Promise<boolean>;
  /** 执行一次命令 */
  run(opts: SandboxRunOptions): Promise<SandboxResult>;
  /** 生命周期清理 */
  dispose?(): Promise<void>;
}
```

### 5.2 后端选择流程

```mermaid
flowchart TD
    START["启动 Agent"] --> CFG{"配置了 sandbox 后端?"}
    CFG -->|"显式指定 bwrap"| CHK_B{"bwrap 可用?"}
    CFG -->|"显式指定 docker"| CHK_D{"docker daemon 可达?"}
    CFG -->|"显式指定 direct"| USE_DIRECT["使用 DirectSandbox"]
    CFG -->|"auto（默认）"| AUTO["按优先级探测"]

    AUTO --> A1["1. bwrap"]
    A1 --> A2["2. docker"]
    A2 --> A3["3. direct"]

    CHK_B -->|"是"| USE_BW["使用 BubblewrapSandbox"]
    CHK_B -->|"否"| FAIL_B["启动失败并报错"]
    CHK_D -->|"是"| USE_DK["使用 DockerSandbox"]
    CHK_D -->|"否"| FAIL_D["启动失败并报错"]

    A1 -->|"可用"| USE_BW
    A1 -->|"不可用"| A2
    A2 -->|"可用"| USE_DK
    A2 -->|"不可用"| USE_DIRECT

    USE_BW --> LOG["日志记录后端与安全等级"]
    USE_DK --> LOG
    USE_DIRECT --> WARN["WARN：未启用沙箱，命令将以宿主权限执行"]
    WARN --> LOG
```

**设计决策**：`auto` 模式允许逐级降级并打印 WARN；显式指定模式下降级视为配置错误，直接失败，避免“以为开了沙箱其实没开”。

---

## 6. Bubblewrap 后端

### 6.1 挂载策略

```mermaid
graph TB
    subgraph HOST["宿主文件系统"]
        H1["/usr /bin /sbin<br/>/lib /lib64"]
        H2["/etc/ld.so.cache<br/>/etc/alternatives<br/>/etc/ssl"]
        H3["/var/lib/miniclaw/sandbox/&lt;conversationId&gt;/workspace"]
        H4["其他所有路径<br/>（/etc/passwd、~/.ssh、.env）"]
    end

    subgraph GUEST["沙箱内视图"]
        G1["/usr /bin /sbin<br/>/lib /lib64  (只读)"]
        G2["/etc/... (只读)"]
        G3["/workspace (读写)"]
        G4["不存在 / 不可见"]
        G5["/proc /dev (独立)<br/>/tmp (tmpfs)"]
    end

    H1 -->|"--ro-bind"| G1
    H2 -->|"--ro-bind"| G2
    H3 -->|"--bind"| G3
    H4 -->|"不挂载"| G4
```

### 6.2 命令构造

```bash
bwrap \
  --ro-bind /usr /usr \
  --ro-bind /bin /bin \
  --ro-bind /sbin /sbin \
  --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 \
  --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
  --ro-bind /etc/alternatives /etc/alternatives \
  --ro-bind /etc/ssl /etc/ssl \
  --bind   /var/lib/miniclaw/sandbox/<conversationId>/workspace /workspace \
  --proc   /proc \
  --dev    /dev \
  --tmpfs  /tmp \
  --unshare-pid \
  --unshare-ipc \
  --unshare-uts \
  --unshare-net \
  --die-with-parent \
  --new-session \
  --cap-drop ALL \
  --chdir /workspace \
  -- /bin/bash -c "<command>"
```

| 参数 | 作用 | 安全收益 |
|------|------|----------|
| `--ro-bind` | 系统目录只读挂载 | 无法篡改系统二进制与配置 |
| `--bind <taskDir> /workspace` | 唯一可写目录 | 每任务独立，防跨任务污染 |
| `--unshare-net` | 独立网络命名空间 | **断网，阻断外传与 SSRF** |
| `--unshare-pid` | 独立 PID 命名空间 | 看不到也杀不掉宿主进程 |
| `--unshare-ipc` / `--unshare-uts` | 隔离 IPC 与主机名 | 缩小侧信道 |
| `--die-with-parent` | 父进程退出即终止 | 防残留孤儿进程 |
| `--new-session` | 新会话，脱离控制终端 | 防终端注入 |
| `--cap-drop ALL` | 丢弃全部 capability | 即使有缺陷也无法提权 |
| `--tmpfs /tmp` | 内存临时目录 | 不落盘，自动清理 |

### 6.3 Python 工具适配

`executePython` 不直接传 `-c`，而是：

1. 将代码写入宿主 `hostWorkspace` 目录的 `script_<random>.py`；
2. 沙箱内执行 `python3 /workspace/script_<random>.py`；
3. 任务结束随宿主 `hostWorkspace` 一并清理。

### 6.4 关键实现约束

- **必须使用 `execFile` 而非 `exec`**，避免 shell 二次解析造成注入。
- **`hostWorkspace` 必须规范化**：`path.resolve` 后校验仍在 `SANDBOX_ROOT` 之下，防路径穿越。
- **bwrap 缺失时 `isAvailable()` 返回 false**：通过 `which bwrap` 或 `bwrap --version` 探测。
- **内核不支持 user namespace 时降级到 direct 并 WARN**。

---

## 7. 资源限制

### 7.1 为什么必须额外做资源限制

bubblewrap 的职责是 **namespace 隔离**，不管理 cgroup 配额。因此：

- 沙箱内 `while true` 仍能吃满 CPU；
- 沙箱内大内存分配仍能触发整机 OOM；
- 沙箱内 fork 炸弹仍能打满进程表。

### 7.2 推荐：cgroup v2 via systemd-run

```bash
systemd-run --scope --quiet \
  -p MemoryMax=512M \
  -p MemorySwapMax=0 \
  -p CPUQuota=100% \
  -p TasksMax=64 \
  -- bwrap ... /bin/bash -c "<command>"
```

前提：miniclaw 以 systemd 服务运行，且服务单元允许 cgroup 委派（`Delegate=yes`）。

### 7.3 简化：prlimit 兜底

```bash
prlimit --as=536870912 --nproc=64 --cpu=30 -- \
  bwrap ... /bin/bash -c "<command>"
```

| 选项 | 含义 | 说明 |
|------|------|------|
| `--as` | 虚拟地址空间上限 | 近似内存限制，非精确 RSS |
| `--nproc` | 进程/线程数上限 | 防 fork 炸弹 |
| `--cpu` | CPU 时间秒数 | 与 timeout 双保险 |
| `--fsize` | 单文件大小上限 | 防单文件写满磁盘（非总配额） |

### 7.4 内存预算（2C2G）

| 项 | 预算 |
|----|------|
| 系统 + systemd | ~250 MB |
| miniclaw（Node 进程） | ~100–150 MB |
| 单沙箱任务（MemoryMax） | ≤512 MB |
| **峰值合计** | **~900 MB** |
| 可用余量 | ~1.1 GB |

**结论**：2GB 内存足够，但并发必须收紧。

### 7.5 并发策略

| 参数 | 现状 | 建议（2C2G） | 理由 |
|------|------|--------------|------|
| `maxConcurrent` | 默认 5 | **1**（上限 2） | 5 个 512MB 任务会打爆 2G |
| 单任务 `MemoryMax` | 无 | 512MB（并发 2 时降到 256MB） | 按并发反比调整 |
| 单任务 `CPUQuota` | 无 | 100%（1 核） | 留 1 核给 Node 与系统 |

### 7.6 磁盘限制（workspace 配额）

bwrap 的命名空间隔离**不限制磁盘用量**：`/workspace` 绑定的是宿主真实目录，一条
`dd if=/dev/zero of=/workspace/big bs=1M count=10G` 就能写满整块盘。分两层缓解：

| 层 | 机制 | 覆盖 | 缺口 |
|----|------|------|------|
| 单文件硬上限 | `prlimit --fsize`（RLIMIT_FSIZE） | 单个文件最大体积 | 不限制文件数量，多文件仍可堆满 |
| workspace 软配额 | 应用层 `du` 检查 `maxWorkspaceBytes` | 整个 workspace 总量 | 检查间隙内（命令执行中）仍可超限 |

**单文件硬上限**已内建于 `wrapWithLimits()`（见 7.3 的 `--fsize`），是内核级硬约束，
command / persistent 两种模式都生效。

**workspace 软配额**是应用层兜底，在「写操作之后 / 作用域结束时」各查一次：

```ts
// best-effort：统计 workspace 总字节，超限抛错中止任务
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);

async function assertWorkspaceQuota(workspace: string, maxBytes: number): Promise<void> {
  const { stdout } = await execFileAsync('du', ['-sb', workspace]);
  const bytes = Number(stdout.split(/\s/)[0]);
  if (bytes > maxBytes) {
    throw new Error(`workspace 超出磁盘配额：${bytes} > ${maxBytes} bytes`);
  }
}
```

`du -sb` 每次都要遍历目录树，有开销；建议只在「file_write 之后」与 `endScope` 前各查一次，
而不是每条命令都查。

> **诚实边界**：以上都不是真正的硬配额——命令执行过程中仍可能在两次检查之间写满磁盘。
> 要硬配额只能上 XFS/btrfs 的 project quota，或把 `/workspace` 换成带 `size=` 的 tmpfs
> （但 tmpfs 失去跨命令持久化）。二者都超出本期范围，列入 P4 之后。

---

## 8. 与现有代码集成

### 8.1 改动清单

| 文件 | 改动类型 | 说明 |
|------|----------|------|
| `src/sandbox/types.ts` | 新增 | `Sandbox` 接口、`SandboxType` / `SandboxMode` 枚举、默认值常量 |
| `src/sandbox/scope.ts` | 新增 | conversation 级 workspace 的建立、越界校验、清理 |
| `src/sandbox/bubblewrap.ts` | 新增 | bwrap 后端 |
| `src/sandbox/docker.ts` | 新增 | Docker 后端（可选，P1 之后） |
| `src/sandbox/direct.ts` | 新增 | 现状逻辑迁移 + 黑名单 |
| `src/sandbox/index.ts` | 新增 | `resolveSandbox()` 选择器 |
| `src/tools.ts` | 修改 | 注入 `Sandbox`；新增 `beginScope`/`endScope`；执行/文件/搜索工具全部走沙箱 |
| `src/agent.ts` | 修改 | `AgentConfig` 增加 `sandbox` / `sandboxType`；构造时解析并注入 |
| `src/cli.ts` | 修改 | 增加 `--sandbox <type>` 与 `--sandbox-mode <mode>`；调整 `server` 的 `-c` 默认值 |
| `src/server.ts` | 修改 | `ServerConfig` 增加 `sandboxType` / `sandboxMode`；调整 `maxConcurrent` 默认值 |
| `.env.example` / `miniclaw.json.example` | 修改 | 新增 `MINICLAW_SANDBOX` 等示例 |
| `docs/` | 新增 | 本文档 |

### 8.2 关键代码骨架

```ts
// src/agent.ts（构造）
constructor(config: AgentConfig) {
  this.config = config;
  this.llm = new LLMProvider(config);
  const settings = loadSandboxSettings({ type: config.sandboxType, mode: config.sandboxMode, ... });
  this.toolExecutor = new ToolExecutor(
    () => (config.sandbox ? Promise.resolve(config.sandbox) : resolveSandbox(settings)),
    { sandboxRoot: settings.root, ... },
  );
}
```

```ts
// src/tools.ts（改造后）
async executeBash(command: string, ctx: ToolExecutionContext): Promise<string> {
  const result = await this.sandbox.run({
    command,
    hostWorkspace: ctx.workspace,   // 由 beginScope(conversationId) 返回，随每次调用传入
    network: false,
    timeoutMs: 30_000,
    maxOutputBytes: 10 * 1024 * 1024,
    env: this.buildSafeEnv(),        // 过滤 LLM_API_KEY 等敏感变量
  });

  if (result.timedOut) throw new Error(`Command timed out: ${command}`);
  if (result.exitCode !== 0 && !result.stdout && !result.stderr) {
    return `Error: command exited with code ${result.exitCode}`;
  }
  return result.stdout || result.stderr || 'Command executed successfully with no output.';
}
```

### 8.3 异步初始化

`Agent` 构造函数是同步的，但 `isAvailable()` 是异步探测。推荐**延迟解析并缓存**：

```mermaid
flowchart LR
    A["Agent 构造（同步）"] --> B{"sandbox 已注入?"}
    B -->|"是"| C["直接使用"]
    B -->|"否"| D["首次工具调用时 await resolveSandbox()"]
    D --> E["缓存到 this.sandbox"]
    E --> C
```

### 8.4 环境变量白名单

```ts
private buildSafeEnv(): Record<string, string> {
  const ALLOW = ['PATH', 'LANG', 'LC_ALL', 'HOME', 'TERM', 'TZ'];
  const DENY = /(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE)/i;
  const env: Record<string, string> = { PATH: '/usr/local/bin:/usr/bin:/bin' };
  for (const key of ALLOW) {
    const v = process.env[key];
    if (v && !DENY.test(key)) env[key] = v;
  }
  return env;
}
```

### 8.5 沙箱粒度与 Session / Conversation 的关系

Miniclaw 已存在两级生命周期，沙箱必须与之对齐。

| 概念 | 载体 | 粒度 | 生命周期 |
|------|------|------|----------|
| **conversation** | SQLite `conversations` 表 | 一次 `executeTask` | 短：`beforeExecute` 创建 → `afterExecute` 结束 |
| **session** | 内存 `Map`（`SessionManager`） | 一个 `userId` | 长：30 分钟无活动过期，保留最近 20 条消息 |

沙箱粒度拆为三个正交维度：

| 维度 | 粒度 | 载体 | 说明 |
|------|------|------|------|
| namespace 隔离边界 | 每命令 | bwrap 进程 | 命令结束即销毁 |
| 文件持久化域 | 每 conversation | `sandbox_root/<conversationId>/workspace` | 任务内跨命令共享 |
| 对话历史 | 每 userId | `SessionManager` | 与沙箱无关 |

**跨命令状态可见性：**

| 状态 | 跨命令保留 | 说明 |
|------|:----------:|------|
| `/workspace` 下的文件 | ✅ | 同一宿主目录 bind 挂载 |
| 环境变量 / shell 变量 | ❌ | 每条命令在新 namespace 内执行 |
| 当前目录（`cd`） | ❌ | 每条命令从 `/workspace` 重新开始 |
| 后台进程 | ❌ | `--die-with-parent` 与 namespace 一同销毁 |
| 网络连接 | ❌ | 每条命令独立 `--unshare-net` |

**不把沙箱绑定到 session 的原因：**

1. session 只承载对话历史，不具备“用户工作区”语义。
2. session 是 30 分钟 TTL 的内存结构，与沙箱生命周期耦合后清理复杂。
3. conversation 拥有持久化 `conversationId` 与日志外键，便于审计。

**作用域管理：**

```ts
// Agent.executeTaskInternal
const execContext = {
  turnCount: 0,
  toolCallCount: 0,
  conversationId: beforeExecuteContext.conversationId,
};

// beginScope 返回 per-task 作用域（workspace + 可选 persistent 沙箱），
// 挂到 execContext.scope，而不是存进共享单例 —— 这是并发安全的关键。
execContext.scope = await this.toolExecutor.beginScope(execContext.conversationId!);
try {
  return await this.runLoop(task, onProgress, execContext, ctx);
} finally {
  await this.toolExecutor.endScope(execContext.scope);
}
```

### 8.6 两种执行模式

| 维度 | `command`（默认） | `persistent`（需显式开启） |
|------|-------------------|----------------------------|
| 隔离边界 | 每命令重建 namespace | 每 conversation 一个常驻 namespace |
| 文件状态 | 共享 workspace | 共享 workspace |
| 进程 / 环境状态 | 不保留 | 保留 |
| 后台服务 | 不支持 | 支持 |
| 隔离强度 | 强（污染不累积） | 中（状态可被后续命令继承） |
| 内存开销 | 零常驻 | 每 conversation 一个常驻 shell |
| 网络策略粒度 | 可按单条命令决策 | 整会话统一 |
| 实现复杂度 | 一次 `execFile` 调用 | 需输出分帧与进程管理 |

**persistent 模式实现方式：**

沙箱内常驻 shell，从 stdin 接收命令，用标记分帧输出：

```bash
bwrap <挂载与隔离参数> -- /bin/bash -c '
  while IFS= read -r cmd; do
    printf "===BEGIN===\n"
    eval "$cmd" 2>&1
    printf "\n===END:%d===\n" "$?"
  done'
```

Node 侧持有该进程的 stdin / stdout，按 `===BEGIN===` 与 `===END:<code>===` 切分每次结果。

> 不建议从外部 `nsenter` 进入 bwrap 创建的 user namespace：非特权场景下需要复杂 uid 映射，脆弱且难维护。

**选择建议：**

```mermaid
flowchart TD
    T["任务开始"] --> Q{"需要跨命令的<br/>进程或环境状态?"}
    Q -->|"否（绝大多数情况）"| A["command 模式<br/>最强隔离 · 零常驻内存"]
    Q -->|"是"| B["persistent 模式<br/>常驻 shell · 保留状态"]
    A --> X["任务结束：清理 workspace"]
    B --> X
```

绝大多数 Agent 工作流依靠文件系统推进，`command` 模式即可满足；只有“启动后台服务再访问”这类任务才需要 `persistent`。

---

## 9. 代码实现方案

### 9.1 文件结构

```mermaid
graph TB
    subgraph NEW["新增：src/sandbox/"]
        T["types.ts<br/>接口与默认值"]
        S["scope.ts<br/>workspace 作用域"]
        D["direct.ts<br/>宿主直连（兜底）"]
        B["bubblewrap.ts<br/>bwrap 后端"]
        K["docker.ts<br/>Docker 后端（可选）"]
        I["index.ts<br/>配置与选择器"]
    end
    subgraph MOD["修改"]
        TL["tools.ts<br/>ToolExecutor 接入沙箱"]
        AG["agent.ts<br/>作用域生命周期"]
        CL["cli.ts / server.ts<br/>选项透传"]
        SC["tools-schema.ts<br/>工具描述"]
    end

    I --> B
    I --> K
    I --> D
    TL --> I
    TL --> S
    AG --> TL
    CL --> AG
    SC -.-> TL
```

| 文件 | 类型 | 行数量级 | 说明 |
|------|------|----------|------|
| `src/sandbox/types.ts` | 新增 | ~60 | 补全 5.1 的接口，增加默认值常量与枚举 |
| `src/sandbox/scope.ts` | 新增 | ~60 | conversation 级 workspace 的建立、校验、清理 |
| `src/sandbox/direct.ts` | 新增 | ~70 | 迁移现有执行逻辑，保留黑名单 |
| `src/sandbox/bubblewrap.ts` | 新增 | ~150 | 核心后端，含 prlimit 包装 |
| `src/sandbox/index.ts` | 新增 | ~70 | 环境变量装配与后端选择 |
| `src/tools.ts` | 修改 | ~120 行变更 | 构造注入、`beginScope`/`endScope`、执行与文件/搜索工具沙箱化 |
| `src/agent.ts` | 修改 | ~30 行变更 | 配置字段、构造注入、生命周期挂载 |
| `src/cli.ts` | 修改 | ~15 行变更 | 4 个新选项透传 |
| `src/server.ts` | 修改 | ~15 行变更 | `ServerConfig` 扩展 + `/health` 暴露后端 |
| `src/tools-schema.ts` | 修改 | ~6 行变更 | 工具描述告知模型沙箱约束 |

### 9.2 新增：`src/sandbox/types.ts`

在 5.1 的基础上补全枚举与默认值，供各后端共用。

```ts
/**
 * 沙箱后端类型
 *
 * - 'auto'   ：自动选择。启动时按 bwrap → docker → direct 顺序探测，
 *              选用第一个可用后端（见 5.2 后端选择流程）。
 * - 'bwrap'  ：Bubblewrap。基于 Linux bwrap 的最小特权容器，隔离文件
 *              系统/命名空间/网络，无需 root，Linux 上首选。
 * - 'docker' ：Docker 容器。隔离性更强、跨平台；需 docker 可执行文件
 *              与 daemon 可达，远程部署/多租户场景推荐。
 * - 'direct' ：直连模式。不隔离，直接交宿主 exec 执行，作为最后兜底
 *              降级方案，并保留黑名单校验。
 */
export type SandboxType = 'auto' | 'bwrap' | 'docker' | 'direct';

/**
 * 执行模式
 *
 * - 'command'    ：一次性命令模式。每次工具调用新建沙箱 → 执行单条命令
 *                  → 销毁，隔离最干净，适合简单的 bash/python 单次调用。
 * - 'persistent' ：持久化模式。同一 conversation 内复用同一沙箱实例
 *                  （open 一次、多次执行），任务结束再 dispose，适合需要
 *                  保留环境状态（安装的包、变量、文件）的 agent 工作流。
 */
export type SandboxMode = 'command' | 'persistent';

/**
 * 单次执行请求：描述“要跑什么、以什么资源约束跑”。
 * 除 command 外所有字段均可选，缺省时由 SANDBOX_DEFAULTS 兜底。
 */
export interface SandboxRunOptions {
  /** 必填。要执行的 shell 命令字符串，直接传给沙箱内的 shell。 */
  command: string;
  /**
   * 宿主侧 workspace 的绝对路径（由 SandboxScope.begin(conversationId) 返回，如
   * /root/.miniclaw/<conversationId>/workspace）。
   * 后端会将该宿主目录绑定挂载到沙箱内的 guestWorkdir（/workspace），
   * 命令在沙箱内以 /workspace 为工作目录执行。
   * 注意区分两侧路径：宿主侧 = 真实磁盘路径；客户侧（沙箱内）= /workspace。
   */
  hostWorkspace?: string;
  /**
   * 只读挂载列表：把宿主路径 host 以只读方式挂载到沙箱内 guest。
   * 用于让沙箱读取宿主预置资源（代码库、数据集、工具链），但禁止修改宿主。
   */
  readOnlyMounts?: Array<{ host: string; guest: string }>;
  /**
   * 环境变量白名单（调用方已过滤掉敏感变量，如 API_KEY、MINICLAW_API_KEY）。
   * 注入沙箱进程，提供任务运行所需的最小环境。
   */
  env?: Record<string, string>;
  /** 命令超时（毫秒），默认 30000。超时强制终止进程，结果 timedOut=true。 */
  timeoutMs?: number;
  /**
   * stdout+stderr 输出截断上限（字节），默认 10MB。
   * 超过则截断，结果 truncated=true，防止 LLM 上下文被海量输出淹没。
   */
  maxOutputBytes?: number;
  /**
   * 是否允许网络访问，默认 false（断网）。
   * true 时后端才放行网络（bwrap 不卸载网络命名空间 / docker 不设 --network none），
   * 防止 agent 偷偷外联。
   */
  network?: boolean;
  /** 内存上限（字节），默认 512MB。映射为 prlimit --as / docker --memory。 */
  memoryLimitBytes?: number;
  /** CPU 配额百分比，默认 100（单核满）。映射为 prlimit --cpu / docker --cpus。 */
  cpuQuotaPercent?: number;
  /** 最大进程数，默认 64。映射为 prlimit --nproc / docker --pids-limit，防 fork 炸弹。 */
  maxProcesses?: number;
  /**
   * 单文件大小上限（字节），默认 512MB。映射为 prlimit --fsize（RLIMIT_FSIZE），
   * 防 `dd if=/dev/zero of=/workspace/big` 这类单文件塞满磁盘。
   * 注意它限制的是「单个文件」，不是 workspace 总磁盘配额（见 7.6）。
   */
  maxFileBytes?: number;
}

/**
 * 执行结果：描述“命令跑完的结果”。
 */
export interface SandboxResult {
  /** 命令退出码。0 表示成功，非 0 表示失败，上层据此判断工具是否执行成功。 */
  exitCode: number;
  /** 标准输出。工具执行结果返回给 LLM 的主要载体。 */
  stdout: string;
  /** 标准错误输出。用于诊断失败原因，通常与 stdout 合并回传给 LLM。 */
  stderr: string;
  /** 是否因超时被终止。true 时上层需告知 LLM“命令超时”，而非误报为正常失败。 */
  timedOut: boolean;
  /**
   * 是否因超过 maxOutputBytes 被截断。true 时提示 LLM“输出被截断”，
   * 避免其基于不完整输出做错误推理。
   */
  truncated: boolean;
  /**
   * 实际执行的后端名（如 'bwrap' / 'docker' / 'direct'），用于日志与审计，
   * 尤其明确 auto 降级后实际走了哪条路径。
   */
  backend: string;
}

/**
 * 所有后端必须实现的契约。direct / bubblewrap / docker 三种实现
 * 面向此接口编程，使 tools.ts 可无缝替换后端。
 */
export interface Sandbox {
  /** 后端标识名（'bwrap' / 'docker' / 'direct'），用于回填 result.backend 与日志。 */
  readonly name: string;
  /** 探测当前环境是否可用（bwrap 是否安装、docker daemon 是否可达）。 */
  isAvailable(): Promise<boolean>;
  /** 核心方法：执行一次命令并返回结果。资源限制、挂载、环境注入均在此完成。 */
  run(opts: SandboxRunOptions): Promise<SandboxResult>;
  /** 可选生命周期清理钩子。persistent 模式用于关闭沙箱、清理临时资源。 */
  dispose?(): Promise<void>;
}

/**
 * 全局默认值。as const 使各值成为字面量只读类型，避免被误改，
 * 各后端可安全复用。
 */
export const SANDBOX_DEFAULTS = {
  /** 默认超时 30 秒，与旧实现 execAsync 的 timeout: 30000 一致。 */
  timeoutMs: 30_000,
  /** 默认输出上限 10MB，与旧实现 maxBuffer: 1024*1024*10 一致。 */
  maxOutputBytes: 10 * 1024 * 1024,
  /** 默认内存上限 512MB，对应 prlimit --as=536870912。 */
  memoryLimitBytes: 512 * 1024 * 1024,
  /** 默认 CPU 配额 100%（单核）。 */
  cpuQuotaPercent: 100,
  /** 默认最大进程数 64，对应 prlimit --nproc=64。 */
  maxProcesses: 64,
  /** 默认单文件大小上限 512MB，对应 prlimit --fsize=536870912。 */
  maxFileBytes: 512 * 1024 * 1024,
  /**
   * 沙箱内统一工作目录（固定值）。宿主的 conversation workspace 被挂载到该路径，
   * 沙箱内命令始终在此执行，与 hostWorkspace 字段无关。
   */
  guestWorkdir: '/workspace',
} as const;
```

#### 类型职责小结

| 维度 | 类型 | 说明 |
|------|------|------|
| 输入侧 | `SandboxRunOptions` | 10 个可选项 + `command` 必填项 |
| 输出侧 | `SandboxResult` | 6 个字段，含 `timedOut` / `truncated` / `backend` 三个诊断字段 |
| 能力侧 | `Sandbox` | `name` / `isAvailable` / `run` / `dispose?` 四个成员 |
| 选择侧 | `SandboxType` | 4 种后端（auto / bwrap / docker / direct） |
| 生命周期侧 | `SandboxMode` | 2 种模式（command / persistent） |
| 兜底侧 | `SANDBOX_DEFAULTS` | 7 个默认值（timeout / 输出 / 内存 / CPU / 进程数 / 单文件 / guestWorkdir） |

三组类型共同构成第 5 章沙箱抽象层的“契约”：

- **调用方（`tools.ts`）** 只面向 `Sandbox` 接口与 `SandboxRunOptions` / `SandboxResult` 编程；
- **实现方（direct / bubblewrap / docker）** 各自实现 `Sandbox`，读取同一份 `SANDBOX_DEFAULTS`；
- **配置方（`cli.ts` / `server.ts` / 环境变量）** 通过 `SandboxType` 选择后端、通过 `SandboxMode` 决定生命周期。

`timedOut` / `truncated` / `backend` 三个诊断字段尤其重要：它们让 agent 能区分“命令正常失败”“被超时强杀”“输出被截断”三种情况，并让审计日志能追溯实际执行路径。

### 9.3 新增：`src/sandbox/scope.ts`

负责 conversation 级 workspace 的建立与清理，并提供路径穿越校验。

```ts
import * as fs from 'fs';
import * as path from 'path';

export interface ScopeConfig {
  /** 所有 conversation workspace 的根目录 */
  root: string;
  /** 任务结束后是否保留 workspace */
  keepWorkspace: boolean;
}

/**
 * 每个 conversation 独占一个 workspace 目录：
 *   <root>/<conversationId>/workspace
 * namespace 每次命令重建，但该目录在同一任务内持续存在。
 *
 * **并发安全设计：本类是无状态的。**
 * 不再保存 conversationId / dir 字段，所有操作显式传参。
 * 原因：ToolExecutor 是 server 级共享单例，多个并发任务会交错调用 begin/end；
 * 若把 workspace 存进实例字段，A 的 begin 会被 B 覆盖，A 随后的命令就落到 B 的
 * workspace —— 跨 conversation 串扰。所以 begin() 只返回路径，由调用方挂到
 * per-task 上下文（execContext.scope.workspace），执行命令时再显式传入。
 */
export class SandboxScope {
  constructor(private readonly config: ScopeConfig) {}

  /** 将 conversationId 清洗为安全目录名，防止携带路径分隔符等 */
  private idToDir(conversationId: string): string {
    return conversationId.replace(/[^a-zA-Z0-9_.-]/g, '_');
  }

  /**
   * 建立 workspace 目录，返回宿主侧绝对路径（…/<conversationId>/workspace）。
   * 不保存任何状态，返回值由调用方持有。
   */
  begin(conversationId: string): string {
    const dir = path.join(this.config.root, this.idToDir(conversationId));
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    return workspace;
  }

  /**
   * 将相对路径解析到 workspace 内，越界则抛错。
   * base 必须是 begin() 返回的 workspace 路径（宿主侧），不是 <root>/<id>。
   */
  resolveInside(base: string, relativePath: string): string {
    const abs = path.resolve(base, relativePath);
    const rel = path.relative(base, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`路径越界，超出 sandbox workspace：${relativePath}`);
    }
    return abs;
  }

  /**
   * 清理指定 conversation 的整个目录（含 workspace）。
   * keepWorkspace=true 时跳过。
   */
  end(conversationId: string): void {
    if (this.config.keepWorkspace) return;
    const dir = path.join(this.config.root, this.idToDir(conversationId));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
```

### 9.4 新增：`src/sandbox/direct.ts`

把现有行为原样迁移，作为永不可用的最后兜底。黑名单从 `ToolExecutor` 迁移到此处。

```ts
import { exec } from 'child_process';
import { promisify } from 'util';
import { Sandbox, SandboxResult, SandboxRunOptions, SANDBOX_DEFAULTS } from './types';

const execAsync = promisify(exec);

/** 从 tools.ts 迁移而来的危险命令黑名单（仅作为无隔离时的兜底） */
const DANGEROUS_PATTERNS = [
  /\bsudo\b/,
  /\brm\s+-r?\s*\/\s*/,
  /\bmv\s+\S+\s+\/\s*/,
  /\bchmod\s+777\s+\//,
  /\bchown\s+\S+:\S+\s+\//,
  /\bmount\b/,
  /\bumount\b/,
  /\bkill\s+-9\s+1\b/,
  /\bshutdown\b/,
  /\breboot\b/,
  /\bpkill\b/,
  /\b:>.*\/etc\//,
  /\bcat\s+.*>.*\/etc\//,
];

export class DirectSandbox implements Sandbox {
  readonly name = 'direct';

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async run(opts: SandboxRunOptions): Promise<SandboxResult> {
    if (DANGEROUS_PATTERNS.some((p) => p.test(opts.command.toLowerCase()))) {
      throw new Error(`Potentially dangerous command blocked: ${opts.command}`);
    }

    const timeoutMs = opts.timeoutMs ?? SANDBOX_DEFAULTS.timeoutMs;
    const maxBuffer = opts.maxOutputBytes ?? SANDBOX_DEFAULTS.maxOutputBytes;

    try {
      const { stdout, stderr } = await execAsync(opts.command, {
        timeout: timeoutMs,
        maxBuffer,
        cwd: opts.hostWorkspace,
        // 替换语义（与 BubblewrapSandbox 一致）：环境变量完全由此处决定，
        // 默认不继承 process.env，宿主密钥（LLM_API_KEY 等）不会进入子进程。
        // 必须显式给出 PATH，否则连 `ls` 都可能因找不到命令而失败。
        env: {
          PATH: opts.env?.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          ...opts.env,
        },
      });
      return { exitCode: 0, stdout, stderr, timedOut: false, truncated: false, backend: this.name };
    } catch (error: any) {
      const timedOut = error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT';
      const truncated = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      return {
        exitCode: typeof error.code === 'number' ? error.code : 1,
        stdout: error.stdout ?? '',
        stderr: error.stderr ?? '',
        timedOut,
        truncated,
        backend: this.name,
      };
    }
  }
}
```

### 9.5 新增：`src/sandbox/bubblewrap.ts`

核心后端。`run()` 只做三件事：拼装 argv、套上资源限制、执行并归一化结果。

> 对内核机制不熟悉？逐段通俗讲解见 [`sandbox-code-walkthrough.md`](./sandbox-code-walkthrough.md) 第 4 节，本节的代码与其逐行对应。

在阅读代码前，先建立这组内核原语的直觉 —— bwrap 本身几乎不"实现"安全，它只是这些内核特性的**组装器**。

| 原语 | 内核机制 | 在 miniclaw 里的作用 |
|------|----------|---------------------|
| mount ns | `CLONE_NEWNS` | 每个沙箱有独立挂载表，改不到宿主 `/` |
| bind mount | `MS_BIND`，只读再 `MS_REMOUNT\|MS_RDONLY` | 把宿主路径"映射"进沙箱，可选只读 |
| user ns | `CLONE_NEWUSER` | **非特权**用户也能在 ns 内获得 `CAP_SYS_ADMIN` 来执行 mount；ns 内的 root 在宿主上仍是普通用户 |
| PID ns | `CLONE_NEWPID` | 沙箱内只看得见自己的进程，看不到也杀不掉宿主进程 |
| IPC ns | `CLONE_NEWIPC` | 隔离 System V IPC 与 POSIX 共享内存，切断侧信道 |
| UTS ns | `CLONE_NEWUTS` | 隔离 hostname / NIS 域名 |
| network ns | `CLONE_NEWNET` | 独立网络栈：没有网卡、没有路由，等价于断网 |
| capability | `capset` | `--cap-drop ALL` 丢弃全部特权位，uid=0 也无法提权 |
| rlimit | `RLIMIT_AS` / `NPROC` / `CPU` | 由 `prlimit` 施加**进程级**资源上限（bwrap 本身不做） |

> **关于参数顺序**：bwrap 先解析全部参数、统一创建所需命名空间，再按 argv 顺序执行挂载，最后 exec 命令。因此 `--unshare-*` 与挂载参数谁先写不影响正确性；但**挂载之间的相对顺序有效**（后者覆盖前者）。

```ts
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import { Sandbox, SandboxResult, SandboxRunOptions, SANDBOX_DEFAULTS } from './types';

const execFileAsync = promisify(execFile);

/**
 * 只读挂载的系统目录。
 *
 * 为什么不直接 --ro-bind / /？
 *   整根只读挂载会把宿主的一切（/etc/passwd、~/.ssh、.env、其他项目）
 *   暴露给沙箱，等于没隔离。这里只挑"运行命令所必需"的最小集合：
 *     - /usr /bin /sbin /lib /lib64：可执行文件与动态库
 *     - /etc/ld.so.cache            ：动态链接器缓存，缺了会导致库找不到
 *     - /etc/alternatives           ：Debian/Ubuntu 的软链中转目录
 *     - /etc/ssl /etc/ca-certificates：TLS 根证书（若需联网或校验签名）
 *
 * 各目录是否存在由运行时判断：例如部分镜像没有 /lib64，
 * 对不存在的源路径做 bind 会让 bwrap 直接报错退出。
 */
const SYSTEM_RO_BINDS = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/etc/alternatives',
  '/etc/ld.so.cache',
  '/etc/ssl',
  '/etc/ca-certificates',
];

export class BubblewrapSandbox implements Sandbox {
  readonly name = 'bwrap';
  /**
   * prlimit 可用性缓存（三态）：
   * - undefined：尚未探测过（懒探测）；
   * - true      ：宿主存在 prlimit 二进制，可用；
   * - false     ：不存在，需退化为纯 bwrap（由 systemd 的 MemoryMax 兜底）。
   *
   * 由 hasPrlimit() 惰性初始化：首次调用时执行一次
   * `prlimit --version` 探测并缓存结果，后续 run() 直接复用，
   * 避免每条命令都重复启动探测进程。
   * wrapWithLimits() 据此决定是否用 prlimit 包装 bwrap，以施加
   * 内存（--as）/进程数（--nproc）/CPU 时间（--cpu）限制。
   */
  private prlimitAvailable?: boolean;

  /**
   * 探测 bwrap 是否可用。
   *
   * 只执行 `--version`，不创建任何命名空间，开销极小。
   * 返回 false 的常见原因：
   *   1. 未安装 bubblewrap；
   *   2. 内核禁用了非特权 user namespace
   *      （`kernel.unprivileged_userns_clone=0`，或被容器 runtime 的 seccomp 拦截）；
   *   3. 部分加固内核通过 AppArmor 限制非特权用户创建 user namespace，
   *      此时需要为 bwrap 单独放行（Ubuntu 24.04 的
   *      `kernel.apparmor_restrict_unprivileged_userns=1` 就属于这种情况）。
   *
   * 注意这里只探测"能不能跑"，不验证隔离是否真的生效；
   * 隔离效果需要用 14.2 节的集成测试来验证。
   */
  async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync('bwrap', ['--version'], { timeout: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 执行一条命令，返回结构化结果。
   *
   * 为什么用 execFile 而不是 exec（这是一个安全要点，不是风格问题）：
   *   exec()     → 内部走 `/bin/sh -c "<command>"`，命令串会先被【沙箱外的宿主 shell】
   *                解析一遍。`$(...)`、反引号、管道都会在进入沙箱之前就被求值，
   *                等于给了一条绕过隔离的执行路径。
   *   execFile() → 直接 execve，argv 原样传给 bwrap，中间没有任何 shell。
   *
   * 沙箱内的 shell 由我们在 argv 末尾显式指定（`/bin/bash -c`），它运行在沙箱内部，
   * 这是预期行为；而"宿主侧再解析一次"才是必须避免的。
   */
  async run(opts: SandboxRunOptions): Promise<SandboxResult> {
    const timeoutMs = opts.timeoutMs ?? SANDBOX_DEFAULTS.timeoutMs;
    const maxOutputBytes = opts.maxOutputBytes ?? SANDBOX_DEFAULTS.maxOutputBytes;

    // 宿主侧的 conversation workspace。
    // 0700：只有服务运行用户可进入，避免同机其他账户窥探任务产物。
    const hostWorkdir = opts.hostWorkspace ?? process.cwd();
    fs.mkdirSync(hostWorkdir, { recursive: true, mode: 0o700 });

    const argv = this.buildArgv(opts, hostWorkdir);
    const { file, args } = await this.wrapWithLimits('bwrap', argv, opts, timeoutMs);

    try {
      const { stdout, stderr } = await execFileAsync(file, args, {
        // wall-clock 超时：到点后由 Node 向子进程发送下面的 killSignal
        timeout: timeoutMs,
        // 必须用 SIGKILL，而不是 execFile 默认的 SIGTERM：
        //   命令串里可能包含会捕获/忽略 SIGTERM 的 shell 内建或子进程，
        //   而信号未必能完整转发到沙箱内的整棵进程树。
        //   SIGKILL 不可捕获、不可忽略，能确保超时后进程真正消失。
        //   （随之产生的僵尸进程由 bwrap 在新 PID 命名空间里的 init 进程回收）
        killSignal: 'SIGKILL',
        // 输出上限：超限时 Node 会杀掉子进程并抛 ERR_CHILD_PROCESS_STDIO_MAXBUFFER。
        // 防的是 `yes`、`cat /dev/urandom` 这类输出洪泛把宿主内存打爆。
        maxBuffer: maxOutputBytes,
        // 子进程的环境变量【完全由此处决定】，默认不继承 process.env。
        // 这是"密钥不进沙箱"的关键一环：
        //   LLM_API_KEY / MINICLAW_API_KEY 等不会出现在沙箱内，
        //   即使命令被提示注入操纵，也读不到凭据。
        // 注意 env 是替换语义（不是合并），所以必须显式给出 PATH，
        // 否则沙箱内连 `ls` 都可能因找不到命令而失败。
        env: {
          PATH: opts.env?.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          ...opts.env,
        },
      });
      return { exitCode: 0, stdout, stderr, timedOut: false, truncated: false, backend: this.name };
    } catch (error: any) {
      return this.toResult(error);
    }
  }

  /**
   * 拼装 bwrap 参数。
   *
   * 分组顺序是"挂载 → 隔离 → 加固 → 命令"，仅为可读性；
   * 正确性只依赖挂载操作之间的相对顺序（详见本节开头的说明）。
   * 子类（persistent 模式）复用此方法，故为 protected。
   */
  protected buildArgv(opts: SandboxRunOptions, hostWorkdir: string): string[] {
    const guest = SANDBOX_DEFAULTS.guestWorkdir;
    const argv: string[] = [];

    // ── 1. 只读挂载系统目录 ──────────────────────────────────────
    // `--ro-bind SRC DEST` 等价于 bind mount 后再 remount 为只读。
    // 沙箱内的进程仍需要这些路径才能跑起来（动态链接器找 /lib，
    // TLS 找 /etc/ssl），但它们绝不能可写 —— 否则一条命令就能替换
    // 系统二进制或植入持久化后门。
    for (const p of SYSTEM_RO_BINDS) {
      if (fs.existsSync(p)) argv.push('--ro-bind', p, p);
    }
    // 调用方额外声明的只读路径，例如把项目源码以只读方式暴露给沙箱
    for (const m of opts.readOnlyMounts ?? []) {
      argv.push('--ro-bind', m.host, m.guest);
    }

    // ── 2. 唯一可写目录 ──────────────────────────────────────────
    // `/workspace` 是沙箱内唯一可写的位置，对应宿主上的 conversation workspace。
    // `--dir` 先建出该目录，`--bind` 再用宿主目录的可写 bind mount 覆盖它。
    // bwrap 其实会自动补建 bind 目的地，显式 `--dir` 是为了不依赖该隐式行为，
    // 也让"这里会有一个目录"这一意图在参数里可见。
    argv.push('--dir', guest, '--bind', hostWorkdir, guest);

    // ── 3. 基础伪文件系统 ────────────────────────────────────────
    // --proc /proc ：挂载全新的 procfs。必须是新的 —— 若沿用宿主 /proc，
    //                沙箱内 `ps` 能看到全部宿主进程，其命令行与环境变量
    //                可能直接泄露密钥。
    // --dev /dev   ：挂载最小化的设备集（/dev/null、/dev/zero、/dev/urandom、
    //                /dev/tty 等），避免接触到 /dev/sda、/dev/mem 这类真实设备。
    // --tmpfs /tmp ：内存文件系统。既不落盘、不留残留，也看不到宿主 /tmp
    //                （宿主 /tmp 常存放着其他任务或用户的可读文件）。
    //                注意 tmpfs 占用内存，会计入 cgroup 的 MemoryMax。
    argv.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');

    // ── 4. 命名空间隔离 ──────────────────────────────────────────
    // 每个开关对应内核的一个 CLONE_NEW* 标志，含义见本节开头的对照表。
    // --unshare-pid：新 PID 命名空间。沙箱内只看得见自己的进程，
    //                既无法 ps 宿主进程，也无法 kill 它们。
    // --unshare-ipc：新 IPC 命名空间。隔离 System V 信号量/消息队列与
    //                POSIX 共享内存，切断跨边界通信与侧信道。
    // --unshare-uts：新 UTS 命名空间。隔离 hostname，既减少信息泄露，
    //                也避免沙箱内改主机名影响宿主。
    argv.push('--unshare-pid', '--unshare-ipc', '--unshare-uts');

    // --unshare-net：新网络命名空间，等价于断网。
    //   新的网络栈中没有任何来自宿主的网卡与路由，只剩一个处于 down 状态的
    //   loopback；由于已 `--cap-drop ALL`（没有 CAP_NET_ADMIN），沙箱内也无法
    //   把它启用。因此：无法外连（防数据外传）、无法访问内网（防 SSRF）、
    //   甚至连 localhost 服务也起不来。
    //   需要联网必须显式设置 network: true，这属于放宽策略，应单独审计。
    if (!opts.network) argv.push('--unshare-net');

    // ── 5. 安全加固 ──────────────────────────────────────────────
    // --die-with-parent：为沙箱进程设置 PR_SET_PDEATHSIG(SIGKILL)，
    //   bwrap 退出时由内核自动终止沙箱内的整棵进程树 —— 于是 Node 侧
    //   超时 kill 掉 bwrap，就不会留下孤儿进程。
    // --new-session：沙箱内调用 setsid() 脱离控制终端。既防止 TIOCSTI
    //   终端注入（沙箱进程向父终端伪造键盘输入），也避免它进入前台进程组。
    // --cap-drop ALL：丢弃全部 capability（bounding / permitted / effective）。
    //   即使沙箱内 uid 为 0（user namespace 里的"root"），也没有任何特权；
    //   它在宿主上的真实身份始终是非特权的服务账户。
    argv.push('--die-with-parent', '--new-session', '--cap-drop', 'ALL');

    // ── 6. 工作目录与命令 ────────────────────────────────────────
    // `--` 是选项终止符：其后的参数原样交给 execve，不会被 bwrap 当作自己的
    // 选项解析（否则命令里出现的 `--foo` 会被误认为是 bwrap 参数）。
    // 这里的 /bin/bash 是沙箱内那份只读挂载的 bash，而非宿主上可能被改动的 shell。
    argv.push('--chdir', guest, '--', '/bin/bash', '-c', opts.command);

    return argv;
  }

  /**
   * bwrap 只做命名空间隔离，【不做资源限制】—— 沙箱内的 `while true`
   * 依然能吃满 CPU，一次大内存分配依然能让整机 OOM。
   * 因此在 exec bwrap 之前，先用 prlimit 给自身设好 rlimit，三条限制会
   * 沿 fork/exec 链被沙箱内所有进程继承。
   *
   * prlimit 用 exec 替换自身，不产生额外中间进程，所以 bwrap 的父进程
   * 仍然是 Node —— 这一点很重要，它保证了 `--die-with-parent` 的语义不被破坏。
   *
   * prlimit 不可用时退化为纯 bwrap，此时资源上限由 systemd 的 MemoryMax 兜底。
   * 子类（persistent 模式）复用此方法，故为 protected。
   */
  protected async wrapWithLimits(
    file: string,
    args: string[],
    opts: SandboxRunOptions,
    timeoutMs: number,
  ): Promise<{ file: string; args: string[] }> {
    if (!(await this.hasPrlimit())) return { file, args };

    const limits: string[] = [];

    // RLIMIT_AS：虚拟地址空间上限（注意不是常驻内存 RSS）。
    //   优点：内核在 mmap/brk 时直接拒绝，零成本兜底。
    //   缺点：JVM、Go 运行时、部分内存分配器会预留大量虚拟地址，
    //        即使实际 RSS 很小也可能触碰上限而失败。
    //   结论：它适合"防失控"，不能当作精确的内存计量；
    //        精确值应交给 cgroup 的 MemoryMax（见 7.2 节）。
    const mem = opts.memoryLimitBytes ?? SANDBOX_DEFAULTS.memoryLimitBytes;
    if (mem > 0) limits.push(`--as=${mem}`);

    // RLIMIT_NPROC：该用户可创建的进程/线程数上限，用于防 fork 炸弹。
    //   注意内核是按【真实 UID】全局计数的，而 user namespace 内的 uid 会映射回
    //   宿主的服务账户，所以这个值统计的是"该宿主账户下的所有进程"，
    //   设得过小会连带影响 miniclaw 自身的其他进程。
    //   需要精确的进程数控制时，应改用 cgroup 的 pids.max（TasksMax）。
    const procs = opts.maxProcesses ?? SANDBOX_DEFAULTS.maxProcesses;
    if (procs > 0) limits.push(`--nproc=${procs}`);

    // RLIMIT_CPU：累计 CPU 时间（秒）上限，超限时先发 SIGXCPU、再 SIGKILL。
    //   与上面的 wall-clock 超时互补：即使 Node 侧定时器因事件循环被阻塞
    //   而延迟触发，内核仍会在 CPU 时间耗尽时终止进程。
    limits.push(`--cpu=${Math.max(1, Math.ceil(timeoutMs / 1000))}`);

    // RLIMIT_FSIZE：单文件大小上限，防单文件写满磁盘。
    //   注意它不是「总磁盘配额」——多文件仍可堆满 workspace，总配额见 7.6 的软配额。
    const maxFile = opts.maxFileBytes ?? SANDBOX_DEFAULTS.maxFileBytes;
    if (maxFile > 0) limits.push(`--fsize=${maxFile}`);

    return { file: 'prlimit', args: [...limits, '--', file, ...args] };
  }

  /**
   * 探测并缓存 prlimit 是否可用。
   *
   * 探测失败一律视为"不可用"：宁可退化成纯 bwrap（少一层资源限制），
   * 也不要因为探测异常而让所有命令执行失败。
   */
  private async hasPrlimit(): Promise<boolean> {
    if (this.prlimitAvailable === undefined) {
      try {
        await execFileAsync('prlimit', ['--version'], { timeout: 3_000 });
        this.prlimitAvailable = true;
      } catch {
        this.prlimitAvailable = false;
      }
    }
    return this.prlimitAvailable;
  }

  /**
   * 把 execFile 抛出的异常归一化为 SandboxResult。
   *
   * execFile 在三种情况下会 reject，三者都要转成结构化结果，
   * 交给上层（ToolExecutor.formatResult）决定如何呈现，而不是把原始异常
   * 直接抛给模型 —— 模型看不懂 Node 的 Error 对象。
   *   1. 命令退出码非 0        → error.code 为数字，stdout/stderr 仍有值；
   *   2. 超时被 killSignal 杀掉 → Node 置 error.killed = true；
   *   3. 输出超过 maxBuffer     → error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'。
   */
  private toResult(error: any): SandboxResult {
    // killed 只在"Node 主动 kill（超时）"时为 true；
    // 再校验信号为 SIGKILL，避免把"命令自己收到 SIGKILL"误判成超时。
    const timedOut = error.killed === true && error.signal === 'SIGKILL';
    const truncated = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    return {
      // 超时统一映射为 124（沿用 GNU timeout 约定），便于日志与告警按退出码聚合
      exitCode: typeof error.code === 'number' ? error.code : timedOut ? 124 : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      timedOut,
      truncated,
      backend: this.name,
    };
  }
}
```

### 9.6 persistent 模式

`command` 模式每条命令都在全新的命名空间里执行，因此**进程与环境状态不会保留**：`cd` 失效、`export` 失效、`npm run dev &` 起的服务立刻被回收。`persistent` 模式补的正是这一块——沙箱在整个 conversation 期间不退出，内里留一个常驻 shell 逐条接收命令。

一句话概括：**`command` 模式是"每次开一间房"，`persistent` 模式是"开一间房、留一个服务员"。**

```mermaid
sequenceDiagram
    participant N as Node（ToolExecutor）
    participant B as bwrap + 沙箱内常驻 bash
    Note over N,B: open()：开房，启动常驻 shell
    N->>B: 写入一行 true（握手探活）
    B-->>N: 输出 + __MCL_END__:0
    Note over N,B: 每条命令：投递一行、等一个标记
    N->>B: 写入 cd /workspace && export FOO=bar
    B-->>N: 输出 + __MCL_END__:0
    N->>B: 写入 echo $FOO
    B-->>N: bar + __MCL_END__:0
    Note over N,B: close()：关房，整棵进程树一并回收
    N->>B: SIGKILL
```

```ts
import * as fs from 'fs';
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { SandboxRunOptions, SANDBOX_DEFAULTS } from './types';
import { BubblewrapSandbox } from './bubblewrap';

/**
 * 输出分帧标记（frame marker）。
 *
 * 沙箱内的 shell 每执行完一条命令，就往输出里追加一行 `__MCL_END__:<退出码>`。
 * 宿主侧靠这一行把连续不断的字节流切开，判断"哪一段输出属于哪一条命令"。
 * 它是本模式唯一需要双方共同遵守的约定（协议）。
 *
 * 之所以不用"读到 EOF 就算结束"，是因为管道在整个会话期间不会关闭，
 * 只有进程退出才有 EOF —— 那样第二条命令就永远等不到结果了。
 */
const END_MARK = '__MCL_END__';

export class BubblewrapPersistentSandbox extends BubblewrapSandbox {
  readonly name = 'bwrap-persistent';

  /** bwrap 进程句柄；undefined 表示尚未 open() 或已 close() */
  private child?: ChildProcessWithoutNullStreams;

  /**
   * 尚未消费的原始输出。
   *
   * 管道是流式的：一次 `data` 事件可能只送来半行（例如只收到 `__MCL_END__`，
   * 后面的 `:0\n` 还在路上）。所以不能来什么解析什么，必须先攒在缓冲里，
   * 等到能定位出一个完整的标记行时再出结果。
   */
  private buffer = '';

  /**
   * 单条命令输出上限（字节）。与 command 模式的 maxBuffer 语义一致：
   * 缓冲超过该值仍等不到完整标记行，说明输出失控，截断并判脏。
   * open() 时由 opts.maxOutputBytes 设定。
   */
  private maxOutputBytes = SANDBOX_DEFAULTS.maxOutputBytes;

  /**
   * 当前等待结果的那条命令的回调。
   * 同一时刻最多挂一个 —— 命令是串行执行的，这也顺便构成了并发保护。
   */
  private pending?: (r: { output: string; exitCode: number; truncated: boolean }) => void;

  /**
   * 会话是否已经"脏"了。
   *
   * 触发场景：某条命令超时。此时我们只是放弃了等待，沙箱里那条命令其实还在跑；
   * 它迟到的输出会被下一次 send() 误当成新命令的结果（串味）。
   * 因此超时后必须标记为脏，要求上层 close() 重建沙箱，而不是继续复用。
   */
  private dirty = false;

  /**
   * 沙箱内常驻的 shell 脚本。
   *
   * 逻辑极简：循环「读一行 → 执行 → 打印标记」。
   * 关键就在于这个 while 循环让 shell 进程**不退出**，于是它所在的命名空间
   * （PID / 网络 / 挂载视图）在整个 conversation 期间持续存活 —— 这才是
   * persistent 模式能保留 `cd`、环境变量、后台进程的根本原因。
   *
   * 三处细节：
   *   - `IFS= read -r`：`-r` 关闭反斜杠转义（否则命令里的 `\` 会被吞掉），
   *     `IFS=` 防止行首行尾的空格被裁掉。
   *   - `2>&1`：把 stderr 并进 stdout。因为宿主侧只解析一条流，
   *     合并后顺序才是确定的；分开读会在两个管道间交错、乱序。
   *   - `$?`：上一条命令的退出码，随标记一起回传，供上层判断成败。
   *   - 用字符串拼接而非模板字符串：模板字符串里的 `${...}` 会被 TypeScript
   *     当成插值展开，而这里要的是原样的 shell 语法。
   */
  static readonly SCRIPT =
    'while IFS= read -r __mcl_cmd; do\n' +
    '  eval "$__mcl_cmd" 2>&1\n' +
    '  printf \'\\n__MCL_END__:%d\\n\' "$?"\n' +
    'done\n';

  /**
   * 开门：启动常驻沙箱。
   *
   * 与 command 模式的差别只有一处：argv 末尾的「命令」从用户命令换成了 SCRIPT。
   * 挂载表、命名空间、capability 等隔离参数完全复用父类 buildArgv()，
   * 因此两种模式的安全边界一致，不存在"persistent 模式更弱"的问题。
   */
  async open(opts: SandboxRunOptions): Promise<void> {
    const hostWorkdir = opts.hostWorkspace ?? process.cwd();
    fs.mkdirSync(hostWorkdir, { recursive: true, mode: 0o700 });

    this.maxOutputBytes = opts.maxOutputBytes ?? SANDBOX_DEFAULTS.maxOutputBytes;

    const argv = this.buildArgv(
      { ...opts, command: BubblewrapPersistentSandbox.SCRIPT },
      hostWorkdir,
    );

    // 与 command 模式保持一致：先套 prlimit（内存 / 进程数 / CPU 上限）再 exec bwrap。
    // persistent 模式下沙箱活得更久，资源限制反而更重要。
    const { file, args } = await this.wrapWithLimits(
      'bwrap',
      argv,
      opts,
      opts.timeoutMs ?? SANDBOX_DEFAULTS.timeoutMs,
    );

    this.child = spawn(file, args, {
      // 三条标准流转成管道：
      //   stdin  → 往里写命令
      //   stdout → 读结果（脚本已 2>&1，正常情况只走这里）
      //   stderr → 兜底读 bwrap 自身的报错（那部分不经过沙箱内 shell，不带标记）
      stdio: ['pipe', 'pipe', 'pipe'],
      // 同 command 模式：环境变量完全由这里决定，宿主密钥不会进沙箱
      env: { PATH: opts.env?.PATH ?? '/usr/local/bin:/usr/bin:/bin', ...opts.env },
    });

    this.child.stdout.on('data', this.onData);
    this.child.stderr.on('data', this.onData);

    // 握手探活：投一条 `true`，等它的分帧标记回来。
    // 收到标记说明 shell 已经在沙箱内跑起来、可以接受命令了。
    // 比"固定 sleep 一段时间"可靠得多 —— bwrap 从 clone 到 mount 完成
    // 到底要多久并无保证，机器慢时固定 sleep 会把第一条真命令误判为超时。
    await this.send('true', 5_000);
  }

  /**
   * 输出解析器：把字节流按 END_MARK 切成「一条命令一份输出」。
   *
   * 三步走：拼接缓冲 → 只在能定位到完整标记行时才出结果 → 消费掉已处理部分。
   * 任何一步图省事（比如"看到标记就直接切"）都会在标记被 chunk 边界切断时出错。
   */
  private onData = (chunk: Buffer): void => {
    if (this.dirty) return;                    // 已判死，丢弃迟到输出

    this.buffer += chunk.toString('utf8');

    // 输出洪泛保护：缓冲超过上限仍等不到完整标记行 = 本条命令输出失控。
    // 此时分帧协议已被打乱，无法可靠重同步，截断并判脏（要求 close 重建）。
    if (this.buffer.length > this.maxOutputBytes) {
      const resolve = this.pending;
      this.pending = undefined;
      this.dirty = true;
      resolve?.({ output: this.buffer.slice(0, this.maxOutputBytes), exitCode: 1, truncated: true });
      return;
    }

    const idx = this.buffer.indexOf(END_MARK);
    if (idx === -1) return;                    // 标记还没到，等下一个 chunk

    // 标记行以换行结尾。换行还没到 = 这一行被截断了，继续等，
    // 否则会把 `__MCL_END__:1` 的最后一个字符切掉，退出码解析成错的值。
    const lineEnd = this.buffer.indexOf('\n', idx);
    if (lineEnd === -1) return;

    const marker = this.buffer.slice(idx, lineEnd);          // 形如 "__MCL_END__:0"
    const exitCode = Number(marker.split(':').pop() ?? 1);   // 冒号后的数字即 $?

    // 标记之前的内容就是本条命令的输出。
    // 脚本在标记前故意打了一个换行做分隔，这里去掉它。
    const output = this.buffer.slice(0, idx).replace(/\n$/, '');

    // 已消费的部分从缓冲中切掉，避免下一条命令读到上一条的残留
    this.buffer = this.buffer.slice(lineEnd + 1);

    const resolve = this.pending;
    this.pending = undefined;
    resolve?.({ output, exitCode, truncated: false });
  };

  /**
   * 投递一条命令并等待结果。
   *
   * 串行模型：同一时刻只允许一条命令在飞。这与沙箱内 shell 的行为一致
   * （它按行读、按序执行），也顺带避免了两条命令的输出互相穿插。
   */
  async send(
    command: string,
    timeoutMs = SANDBOX_DEFAULTS.timeoutMs,
  ): Promise<{ output: string; exitCode: number; truncated: boolean }> {
    if (!this.child) throw new Error('persistent sandbox not started, call open() first');
    if (this.dirty) throw new Error('persistent sandbox is dirty (previous command timed out), close() and rebuild');
    if (this.pending) throw new Error('previous command has not returned yet; persistent mode does not support concurrency');

    return new Promise<{ output: string; exitCode: number; truncated: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        // 只能放弃"等待"，没法让沙箱里那条命令停下 —— 所以标记为脏，
        // 由上层 close() 重建。否则它迟到的输出会污染下一条命令的结果。
        this.dirty = true;
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${command}`));
      }, timeoutMs);

      this.pending = (r) => {
        clearTimeout(timer);
        resolve(r);
      };

      // 把命令压成单行写入：沙箱内脚本是「按行读取」，命令里不能出现换行。
      // 代价是 heredoc 与多行脚本在本模式下不可用（见下方限制表）。
      this.child!.stdin.write(command.replace(/\n/g, ' ') + '\n');
    });
  }

  /**
   * 关门：终止常驻沙箱。
   *
   * 用 SIGKILL 而非 SIGTERM：常驻 shell 可能正卡在一条长命令上，
   * 必须无条件收走。沙箱内的整棵进程树会由 `--die-with-parent`
   * （PR_SET_PDEATHSIG）连带清理，不会留下孤儿进程。
   */
  async close(): Promise<void> {
    if (!this.child) return;
    this.child.kill('SIGKILL');
    this.child = undefined;
    this.buffer = '';
    this.pending = undefined;
    this.dirty = false;
  }
}
```

> `open()` 复用父类的 `buildArgv()`，挂载与隔离参数与 `command` 模式完全一致；需将父类的 `buildArgv()` 与 `wrapWithLimits()` 放宽为 `protected`。

#### 执行逻辑（通俗版）

把整段代码读成"**订一间长期包厢**"就通了：

| 步骤 | 代码 | 大白话 |
|------|------|--------|
| **开门** | `open()` | 用和 `command` 模式一模一样的装修标准（挂载/断网/丢权限）开一间房，但房里不放"一条命令"，而是放一个**服务员**（`SCRIPT`）。服务员进去后就站在那儿等着，不退出。 |
| **点名** | `send('true')` | 开门后先喊一句"在吗"。听到应答（标记回来）才确认服务员到岗 —— 比蒙眼等几秒钟靠谱。 |
| **点菜** | `send(cmd)` | 把命令写成一行，从 `stdin` 递进去。服务员 `read` 到一行就 `eval` 执行。 |
| **上菜** | `onData()` | 服务员把输出和"这道菜做完了，退出码是 0"一起喊出来。宿主侧听到标记，就把标记之前的那段输出剪下来，交给这条命令。 |
| **收桌** | `buffer` 切片 | 剪走的部分立刻从缓冲里删掉，免得下一道菜串味。 |
| **关门** | `close()` | 直接 `SIGKILL`。房里所有进程靠 `--die-with-parent` 一起被内核收走。 |

为什么"服务员不退出"这件事如此关键？

> 因为**命名空间是绑在进程上的**。进程一退出，内核立刻销毁它所在的 PID / 网络 / 挂载视图。`command` 模式每条命令都新起一个进程、执行完就死，所以视图跟着消失、`cd` 和 `export` 全没了。`persistent` 模式让 shell 一直活着，视图就一直活着 —— `cd`、环境变量、后台服务自然都还在。

#### 五个必须知道的限制

| 限制 | 原因 | 应对 |
|------|------|------|
| **多行命令不可用** | `send()` 会把 `\n` 压成空格，因为对端是"按行读" | 用 `&&` 串成单行；heredoc 场景退回 `command` 模式 |
| **超时后会话作废** | 放弃等待不等于命令停止，迟到输出会污染下一条 | 已用 `dirty` 标记，上层须 `close()` 后重新 `open()` |
| **同一时刻只能一条命令** | `pending` 只挂一个回调 | `send()` 已显式拒绝并发（抛错而非排队） |
| **输出不能超过 `maxOutputBytes`** | 输出洪泛会撑爆宿主内存 | 缓冲超限即截断并判脏（`truncated = true`），需 `close()` 后重建 |
| **隔离强度与 `command` 模式相同** | 两者共用 `buildArgv()` | 差别只在"状态是否保留"，不在"边界宽窄" —— 但污染会累积（一条命令留下的后门脚本会影响后续命令） |

#### `ToolExecutor` 的接线

> persistent 沙箱是「资源型状态」（进程句柄 + 分帧缓冲 + pending 回调），不能挂在共享的 `ToolExecutor` 字段上。正确的接线见 9.8 / 9.9：`beginScope` 建立 per-task 作用域并 open 常驻沙箱，把句柄放进 `ToolExecutionContext.persistent`，随 `execContext.scope` 每次调用透传，`endScope` 统一 `close()` 回收。这样每个并发任务各持一个独立沙箱，互不串扰。

> 超时恢复语义不变：某条命令超时后，该 per-task 沙箱 `dirty` 置位，后续 `send()` 直接抛错；上层（Agent）据此放弃当前任务或 close 后重建该任务自己的 scope，不再影响其他并发任务。

### 9.7 新增：`src/sandbox/index.ts`

负责环境变量装配与后端选择，是上层唯一需要感知的入口。

```ts
import { Sandbox, SandboxType, SandboxMode } from './types';
import { BubblewrapSandbox } from './bubblewrap';
import { DockerSandbox } from './docker';
import { DirectSandbox } from './direct';
import { logger } from '../logger';

export interface SandboxSettings {
  type: SandboxType;
  mode: SandboxMode;
  root: string;
  keepWorkspace: boolean;
  allowNet: boolean;
  memoryLimitBytes: number;
  cpuQuotaPercent: number;
  maxProcesses: number;
  timeoutMs: number;
  maxOutputBytes: number;
}

/** 合并优先级：显式入参 > 环境变量 > 内置默认值 */
export function loadSandboxSettings(overrides: Partial<SandboxSettings> = {}): SandboxSettings {
  const env = process.env;
  return {
    type: (overrides.type ?? env.MINICLAW_SANDBOX ?? 'auto') as SandboxType,
    mode: (overrides.mode ?? env.MINICLAW_SANDBOX_MODE ?? 'command') as SandboxMode,
    root: overrides.root ?? env.MINICLAW_SANDBOX_ROOT ?? '/tmp/miniclaw-sandbox',
    keepWorkspace: overrides.keepWorkspace ?? env.MINICLAW_SANDBOX_KEEP_WORKSPACE === 'true',
    allowNet: overrides.allowNet ?? env.MINICLAW_SANDBOX_ALLOW_NET === 'true',
    memoryLimitBytes:
      overrides.memoryLimitBytes ?? Number(env.MINICLAW_SANDBOX_MEMORY_MB ?? 512) * 1024 * 1024,
    cpuQuotaPercent: overrides.cpuQuotaPercent ?? Number(env.MINICLAW_SANDBOX_CPU_PERCENT ?? 100),
    maxProcesses: overrides.maxProcesses ?? Number(env.MINICLAW_SANDBOX_MAX_PROCS ?? 64),
    timeoutMs: overrides.timeoutMs ?? 30_000,
    maxOutputBytes: overrides.maxOutputBytes ?? 10 * 1024 * 1024,
  };
}

export async function resolveSandbox(settings: SandboxSettings): Promise<Sandbox> {
  const candidates = (): Sandbox[] => {
    switch (settings.type) {
      case 'direct':
        return [new DirectSandbox()];
      case 'bwrap':
        return [new BubblewrapSandbox()];
      case 'docker':
        return [new DockerSandbox()];
      default:
        return [new BubblewrapSandbox(), new DockerSandbox()];
    }
  };

  for (const sandbox of candidates()) {
    if (await sandbox.isAvailable()) {
      logger.info(
        `[Sandbox] backend=${sandbox.name} mode=${settings.mode} ` +
          `network=${settings.allowNet ? 'on' : 'off'}`,
      );
      return sandbox;
    }
    // 显式指定时不允许静默降级，避免"以为开了沙箱其实没开"
    if (settings.type !== 'auto') {
      throw new Error(`Sandbox backend "${settings.type}" is not available on this system`);
    }
  }

  logger.warn(
    '[Sandbox] 无可用隔离后端，回退到 direct —— 命令将以宿主权限执行，请确认符合安全预期',
  );
  return new DirectSandbox();
}

export * from './types';
export { SandboxScope } from './scope';
```

### 9.8 修改：`src/tools.ts`

**导入与构造**

```diff
-import { exec } from 'child_process';
-import { promisify } from 'util';
 import * as fs from 'fs';
-import * as os from 'os';
 import * as path from 'path';
+import { Sandbox, SandboxResult, SandboxMode, SANDBOX_DEFAULTS } from './sandbox/types';
+import { SandboxScope } from './sandbox/scope';
+import { BubblewrapPersistentSandbox } from './sandbox/bubblewrap';
 
-const execAsync = promisify(exec);
+
+/** 沙箱延迟解析：Agent 构造函数是同步的，isAvailable() 是异步的 */
+export type SandboxProvider = () => Promise<Sandbox>;
+
+export interface ToolExecutorOptions {
+  sandboxRoot: string;
+  keepWorkspace: boolean;
+  allowNet: boolean;
+  timeoutMs: number;
+  maxOutputBytes: number;
+  /** 执行模式：command（每命令新进程）/ persistent（每 conversation 常驻沙箱） */
+  mode: SandboxMode;
+}
+
+/**
+ * 工具执行的 per-task 作用域上下文：由 beginScope 建立、runLoop 每次 execute()
+ * 透传、endScope 回收。不落库到共享单例 —— 并发任务各持一份，杜绝跨
+ * conversation 串扰。persistent 沙箱作为「资源型状态」也一并挂在这里，而不是
+ * 挂在共享的 ToolExecutor 字段上。
+ */
+export interface ToolExecutionContext {
+  /** 当前 conversation 的 workspace 宿主侧绝对路径 */
+  workspace: string;
+  /** 用于 endScope 定位要清理的目录 */
+  conversationId: string;
+  /** persistent 模式下的常驻沙箱句柄；command 模式为 undefined */
+  persistent?: BubblewrapPersistentSandbox;
+}
 
 export class ToolExecutor {
+  private sandbox?: Sandbox;
+  private readonly scope: SandboxScope;
+
+  constructor(
+    private readonly sandboxProvider: SandboxProvider,
+    private readonly options: ToolExecutorOptions,
+  ) {
+    this.scope = new SandboxScope({
+      root: options.sandboxRoot,
+      keepWorkspace: options.keepWorkspace,
+    });
+  }
+
+  /**
+   * 任务开始时由 Agent 调用，建立 per-task 作用域并返回上下文。
+   * 总是建立 workspace；persistent 模式额外 open 一个常驻沙箱。
+   * 只返回、不保存 —— 避免并发任务在共享单例上互相覆盖。
+   */
+  async beginScope(conversationId: string): Promise<ToolExecutionContext> {
+    const workspace = this.scope.begin(conversationId);
+    const ctx: ToolExecutionContext = { workspace, conversationId };
+
+    if (this.options.mode === 'persistent') {
+      const persistent = new BubblewrapPersistentSandbox();
+      await persistent.open({
+        hostWorkspace: workspace,
+        network: this.options.allowNet,
+        env: this.buildSafeEnv(),
+      });
+      ctx.persistent = persistent;
+    }
+    return ctx;
+  }
+
+  /** 任务结束时由 Agent 调用：关常驻沙箱（若有）+ 清理 workspace */
+  async endScope(ctx: ToolExecutionContext): Promise<void> {
+    await ctx.persistent?.close();
+    this.scope.end(ctx.conversationId);
+  }
+
+  private async sandboxInstance(): Promise<Sandbox> {
+    if (!this.sandbox) {
+      this.sandbox = await this.sandboxProvider();
+    }
+    return this.sandbox;
+  }
+
+  /**
+   * 统一执行入口：persistent 走常驻沙箱的 send()，command 走 sandbox.run()，
+   * 两者都归一化为 SandboxResult 交给 formatResult。
+   */
+  private async runInSandbox(ctx: ToolExecutionContext, command: string): Promise<SandboxResult> {
+    if (ctx.persistent) {
+      const { output, exitCode, truncated } = await ctx.persistent.send(command, this.options.timeoutMs);
+      return {
+        exitCode,
+        stdout: output,
+        stderr: '',
+        timedOut: false,
+        truncated,
+        backend: ctx.persistent.name,
+      };
+    }
+
+    const sandbox = await this.sandboxInstance();
+    return sandbox.run({
+      command,
+      hostWorkspace: ctx.workspace,
+      network: this.options.allowNet,
+      timeoutMs: this.options.timeoutMs,
+      maxOutputBytes: this.options.maxOutputBytes,
+      env: this.buildSafeEnv(),
+    });
+  }
```

**`execute` 透传 per-task 上下文**

`execute()` 增加第三个参数 `ctx`，所有工具原样透传；bash/python/file_*/glob/grep 全部走沙箱，web_* 本期仍在宿主执行。

```diff
-  async execute(toolName: string, args: Record<string, any>): Promise<string> {
+  async execute(toolName: string, args: Record<string, any>, ctx: ToolExecutionContext): Promise<string> {
     switch (toolName) {
+      case 'file_read':
+        return this.executeFileRead(args.file_path, args.offset, args.limit, ctx);
+      case 'file_write':
+        return this.executeFileWrite(args.file_path, args.content, ctx);
+      case 'file_edit':
+        return this.executeFileEdit(args.file_path, args.old_string, args.new_string, ctx);
+      case 'glob':
+        return this.executeGlob(args.pattern, args.path, ctx);
+      case 'grep':
+        return this.executeGrep(args.pattern, args.path, args.include, ctx);
       case 'bash':
-        return this.executeBash(args.command);
+        return this.executeBash(args.command, ctx);
       case 'python':
-        return this.executePython(args.code);
+        return this.executePython(args.code, ctx);
       // web_search / web_fetch 本期仍在宿主执行
       ...
     }
   }
```

**`executeBash` 重写**

```diff
   async executeBash(command: string, ctx: ToolExecutionContext): Promise<string> {
-    if (this.isDangerousCommand(command)) {
-      throw new Error(`Potentially dangerous command blocked: ${command}`);
-    }
-
-    try {
-      const { stdout, stderr } = await execAsync(command, {
-        timeout: 30000,
-        maxBuffer: 1024 * 1024 * 10,
-      });
-
-      return stdout || stderr || 'Command executed successfully with no output.';
-    } catch (error: any) {
-      if (error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT') {
-        throw new Error(`Command timed out: ${command}`);
-      }
-      return `Error: ${error.message}`;
-    }
+    const result = await this.runInSandbox(ctx, command);
+    return this.formatResult('Command', command, result);
   }
```

**`executePython` 重写**

```diff
   async executePython(code: string, ctx: ToolExecutionContext): Promise<string> {
-    if (this.isDangerousPythonCode(code)) {
-      throw new Error(`Potentially dangerous Python code blocked:\n${code}`);
-    }
-
-    const tempDir = os.tmpdir();
-    const fileName = `miniclaw_python_${Date.now()}_${Math.random().toString(36).substring(2, 11)}.py`;
-    const filePath = path.join(tempDir, fileName);
-
-    try {
-      fs.writeFileSync(filePath, code);
-
-      const { stdout, stderr } = await execAsync(`python3 ${filePath}`, {
-        timeout: 30000,
-        maxBuffer: 1024 * 1024 * 10,
-      });
-
-      fs.unlinkSync(filePath);
-
-      return stdout || stderr || 'Python script executed successfully with no output.';
-    } catch (error: any) {
-      try {
-        fs.unlinkSync(filePath);
-      } catch (cleanupError) {
-        // Ignore cleanup errors
-      }
-
-      if (error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT') {
-        throw new Error(`Python script timed out:\n${code}`);
-      }
-      return `Error: ${error.message}`;
-    }
+    const fileName = `script_${Date.now()}_${Math.random().toString(36).slice(2, 9)}.py`;
+    const hostPath = this.scope.resolveInside(ctx.workspace, fileName); // 越界即抛错
+    fs.writeFileSync(hostPath, code, { mode: 0o600 });
+
+    try {
+      const result = await this.runInSandbox(
+        ctx,
+        `python3 ${SANDBOX_DEFAULTS.guestWorkdir}/${fileName}`,
+      );
+      return this.formatResult('Python script', code, result);
+    } finally {
+      fs.rmSync(hostPath, { force: true });
+    }
   }
```

**`file_*` / `glob` / `grep` 沙箱化**

设计决策：**所有「会执行东西」的工具统一进沙箱**。file_* / glob / grep 不再用宿主 `fs` / `execAsync` 实现，而是各自翻译成一条沙箱命令，交给 `runInSandbox`。路径边界由沙箱挂载表兜底（`/etc`、`~/.ssh` 根本没挂进去），宿主侧只做「相对路径 → guest 路径」翻译与越界报错。

四个小工具支撑翻译：

```ts
  /** 校验并返回 workspace 相对 posix 路径（如 'src/a.ts'）；越界抛错 */
  private toRel(ctx: ToolExecutionContext, p: string): string {
    const host = this.scope.resolveInside(ctx.workspace, p); // 越界即抛
    const rel = path.relative(ctx.workspace, host) || '.';
    return rel.split(path.sep).join('/');
  }

  /** workspace 相对路径 → 沙箱内绝对 guest 路径（/workspace/...） */
  private toGuest(ctx: ToolExecutionContext, p: string): string {
    return path.posix.join(SANDBOX_DEFAULTS.guestWorkdir, this.toRel(ctx, p));
  }

  /** 单引号包裹；内部单引号用 '"'"' 拼接法转义（等价 '\''，但不含反斜杠） */
  private q(s: string): string {
    return `'${s.replace(/'/g, `'"'"'`)}'`;
  }

  /** UTF-8 → base64：把任意内容压成无引号/换行/空格的安全 token */
  private b64(s: string): string {
    return Buffer.from(s, 'utf8').toString('base64');
  }
```

> `q()` 与 `b64()` 的分工：**路径/模式这类短字符串用 `q()`；正文内容（file_write/file_edit）用 `b64()`**——内容可能含换行、引号、反斜杠，单引号转义会出错，base64 则天然不含任何 shell 特殊字符。

五个工具各翻译成一条**单行**命令（单行是为了同时兼容 persistent 模式「按行读」的限制）：

```ts
  async executeFileRead(filePath: string, offset: number | undefined, limit: number | undefined, ctx: ToolExecutionContext): Promise<string> {
    const guest = this.toGuest(ctx, filePath);
    let cmd = `cat -n ${this.q(guest)}`;   // cat -n 的 6 列行号 + Tab 与原 Node 版一致
    if (limit) {
      const start = offset && offset > 0 ? offset : 1;
      cmd += ` | sed -n ${this.q(`${start},${start + limit - 1}p`)}`;
    }
    const result = await this.runInSandbox(ctx, cmd);
    if (result.exitCode !== 0) return `Error: File not found: ${filePath}`;
    return result.stdout || '(empty file)';
  }

  async executeFileWrite(filePath: string, content: string, ctx: ToolExecutionContext): Promise<string> {
    const guest = this.toGuest(ctx, filePath);
    const cmd =
      `mkdir -p ${this.q(path.posix.dirname(guest))} && ` +
      `printf '%s' ${this.q(this.b64(content))} | base64 -d > ${this.q(guest)}`;
    const result = await this.runInSandbox(ctx, cmd);
    if (result.exitCode !== 0) return `Error: ${result.stderr || result.stdout || 'write failed'}`;
    return `Successfully wrote ${content.split('\n').length} lines to ${filePath}`;
  }

  async executeFileEdit(filePath: string, oldString: string, newString: string, ctx: ToolExecutionContext): Promise<string> {
    const guest = this.toGuest(ctx, filePath);
    // 单行 python：读文件 → base64 解码 old/new → 计数 → 唯一性校验 → 替换 → 写回。
    // (c==1) or sys.exit(...) 用短路求值实现「唯一才继续，否则带消息退出」。
    const script = [
      'import base64,pathlib,sys',
      `p=pathlib.Path(${this.q(guest)})`,
      't=p.read_text()',
      `o=base64.b64decode(${this.q(this.b64(oldString))}).decode()`,
      `n=base64.b64decode(${this.q(this.b64(newString))}).decode()`,
      'c=t.count(o)',
      `(c==1) or sys.exit('Error: The specified text was not found in the file.' if c==0 else 'Error: The specified text appears %d times in the file. Please provide more context to make it unique.'%c)`,
      'p.write_text(t.replace(o,n,1))',
      "print('Successfully edited (replaced 1 occurrence)')",
    ].join(';');
    const result = await this.runInSandbox(ctx, `python3 -c ${this.q(script)}`);
    if (result.exitCode !== 0) return result.stderr || result.stdout || 'Error: edit failed';
    return result.stdout.trim();
  }

  async executeGlob(pattern: string, searchPath: string | undefined, ctx: ToolExecutionContext): Promise<string> {
    // 只允许 glob 元字符 + 常见文件名字符，拒绝空白/引号/分号等，保证可裸拼进 shell 展开
    if (pattern !== pattern.replace(/[^a-zA-Z0-9_./*?{}-]/g, '')) {
      throw new Error(`非法 glob 模式：${pattern}`);
    }
    const full = path.posix.join(this.toRel(ctx, searchPath || '.'), pattern);
    const cmd = `cd ${this.q(SANDBOX_DEFAULTS.guestWorkdir)} && shopt -s globstar nullglob && for f in ${full}; do echo "$f"; done`;
    const result = await this.runInSandbox(ctx, cmd);
    if (result.exitCode !== 0) return `Error: ${result.stderr || result.stdout}`;
    const out = result.stdout.trim();
    return out || `No files found matching pattern: ${pattern}`;
  }

  async executeGrep(pattern: string, searchPath: string | undefined, include: string | undefined, ctx: ToolExecutionContext): Promise<string> {
    const rel = this.toRel(ctx, searchPath || '.');
    let cmd = `cd ${this.q(SANDBOX_DEFAULTS.guestWorkdir)} && grep -rn --color=never`;
    if (include) cmd += ` --include=${this.q(include)}`;
    cmd += ` ${this.q(pattern)} ${this.q(rel)}`;
    const result = await this.runInSandbox(ctx, cmd);
    if (result.exitCode === 1) return `No matches found for pattern: ${pattern}`;   // grep 约定：1 = 无匹配
    if (result.exitCode !== 0) return `Error: ${result.stderr || result.stdout}`;
    const lines = result.stdout.trim().split('\n');
    if (lines.length > 100) return lines.slice(0, 100).join('\n') + `\n... (${lines.length - 100} more matches)`;
    return lines.join('\n');
  }
```

> 关键点：glob/grep 用 `cd /workspace` 后操作**相对路径**，输出里出现的是 `src/a.ts` 而不是 `/workspace/src/a.ts`，与 file_read/file_edit 的入参一致，LLM 拿到的路径可以直接回传。file_read/write/edit 的输出不含路径，直接给绝对 guest 路径更简单。

> 行为变化：file_read 不再做 10MB 预检（由沙箱 `maxOutputBytes` 输出上限兜底）；glob 的 `**` 由 bash `globstar` 承担，`*`/`?`/`{}` 语义与原 Node 版一致，但 mtime 排序与 100 条截断这里从简；glob 暂不支持 `[]` 字符类。

**结果归一化**

```ts
  /** 把 SandboxResult 统一转换为工具返回值 */
  private formatResult(kind: string, input: string, result: SandboxResult): string {
    if (result.timedOut) {
      throw new Error(`${kind} timed out after ${this.options.timeoutMs}ms: ${input.slice(0, 200)}`);
    }

    const output = (result.stdout + result.stderr).trim();

    if (result.truncated) {
      return `${output}\n\n... (output truncated at ${this.options.maxOutputBytes} bytes)`;
    }

    if (!output) {
      return result.exitCode === 0
        ? `${kind} executed successfully with no output.`
        : `Error: ${kind.toLowerCase()} exited with code ${result.exitCode}`;
    }

    return output;
  }
```

**删除的方法**

`isDangerousCommand()` 与 `isDangerousPythonCode()` 从 `ToolExecutor` 移除，黑名单逻辑改由 `DirectSandbox` 承担。宿主侧文件/搜索实现一并删除：`globSync()` / `globWalk()` / `matchGlobPart()` / `escapeGrepPattern()`，以及 `exec` / `promisify` / `os` 导入与 `execAsync`。

> `fs` 仍保留（仅 `executePython` 把脚本落盘到 workspace 时使用）；`path` 保留（`toRel` / `toGuest` / `dirname`）；`buildSafeEnv()` 保持 8.4 的实现。

### 9.9 修改：`src/agent.ts`

**`AgentConfig` 扩展**

```diff
 export interface AgentConfig {
   provider: string;
   apiKey?: string;
   baseURL?: string;
   systemPrompt?: string;
   featurePrompts?: string[];
+
+  // Sandbox 配置
+  /** 直接注入自定义沙箱，用于测试或高级用法 */
+  sandbox?: Sandbox;
+  /** 后端类型，默认 auto */
+  sandboxType?: SandboxType;
+  /** 执行模式，默认 command */
+  sandboxMode?: SandboxMode;
+  /** conversation workspace 根目录 */
+  sandboxRoot?: string;
+  /** 是否允许沙箱内联网，默认 false */
+  sandboxAllowNet?: boolean;
+  /** 任务结束后是否保留 workspace，默认 false */
+  keepSandboxWorkspace?: boolean;
 
   enableMemory?: boolean;
```

**构造函数注入**

```diff
   constructor(config: AgentConfig) {
     this.config = config;
     this.llm = new LLMProvider(config);
-    this.toolExecutor = new ToolExecutor();
+
+    const settings = loadSandboxSettings({
+      type: config.sandboxType,
+      mode: config.sandboxMode,
+      root: config.sandboxRoot,
+      allowNet: config.sandboxAllowNet,
+      keepWorkspace: config.keepSandboxWorkspace,
+    });
+
+    this.toolExecutor = new ToolExecutor(
+      () => (config.sandbox ? Promise.resolve(config.sandbox) : resolveSandbox(settings)),
+      {
+        sandboxRoot: settings.root,
+        keepWorkspace: settings.keepWorkspace,
+        allowNet: settings.allowNet,
+        timeoutMs: settings.timeoutMs,
+        maxOutputBytes: settings.maxOutputBytes,
+        mode: settings.mode,
+      },
+    );
```

**`ExecutionContext` 增加 workspace 字段**

```diff
 interface ExecutionContext {
   turnCount: number;
   toolCallCount: number;
   conversationId?: string;
+  /** per-task 沙箱作用域（workspace + 可选 persistent 句柄），由 beginScope 建立 */
+  scope?: ToolExecutionContext;
 }
```

**生命周期挂载**

```diff
+      // 提升到 try 外，供 finally 回收使用
+      let scopeCtx: ToolExecutionContext | undefined;
+
       const execContext: ExecutionContext = {
         turnCount: 0,
         toolCallCount: 0,
         conversationId: beforeExecuteContext.conversationId
       };
+
+      // 建立 per-task 作用域（workspace + 可选 persistent 沙箱），
+      // 挂到 execContext.scope —— 绝不存进共享单例。
+      scopeCtx = await this.toolExecutor.beginScope(execContext.conversationId ?? taskId);
+      execContext.scope = scopeCtx;
 
       const ctx = this.createBaseContext();
```

```diff
       return result;
     } catch (error) {
       // ===== Hook: onError =====
       await this.hookManager.executeAsync(HOOKS.ON_ERROR, {
         taskId,
         conversationId: undefined,
         error: error as Error,
         phase: 'unknown'
       }).catch(err => {
         logger.warn('[Agent] onError hook error:', err as Error);
       });
       throw error;
+    } finally {
+      // 无论成功失败都回收 scope：关常驻沙箱（若有）+ 清理 workspace（受 keepWorkspace 控制）
+      if (scopeCtx) await this.toolExecutor.endScope(scopeCtx);
     }
   }
```

**工具调用透传**

`runLoop` 里原来 `this.toolExecutor.execute(toolName, args)` 的地方，把 `execContext.scope` 作为 ctx 传入。

```diff
-            result = await this.toolExecutor.execute(toolName, args);
+            result = await this.toolExecutor.execute(toolName, args, executionContext.scope!);
```

> `scope!` 非空断言成立的前提：`executeTaskInternal` 在进入 `runLoop` 前已 `await beginScope` 并写入 `execContext.scope`；直接调用 `runLoop`（无外部 context）的路径不应触发 bash/python 工具，若触发需在入口补齐 beginScope。`ToolExecutionContext` 需从 `./tools` 随 `ToolExecutor` 一并导入（类型导入即可）。

### 9.10 修改：`src/cli.ts`

```diff
     .option('-p, --provider <provider>', 'LLM provider (deepseek, ...)', getDefaultProvider())
     .option('-k, --llm-api-key <key>', 'API key for the LLM provider')
     .option('-b, --llm-base-url <url>', 'Base URL for OpenAI-compatible APIs')
+    .option('--sandbox <type>', 'Sandbox backend: auto|bwrap|docker|direct', 'auto')
+    .option('--sandbox-mode <mode>', 'Execution mode: command|persistent', 'command')
+    .option('--sandbox-root <dir>', 'Root directory for conversation workspaces')
+    .option('--sandbox-allow-net', 'Allow network access inside the sandbox', false)
     .action(async (task: string, options: any) => {
       try {
         const llmApiKey = options.llmApiKey || process.env.LLM_API_KEY;
         if (!llmApiKey) {
           console.error('Error: --llm-api-key is required (or set LLM_API_KEY environment variable)');
           process.exit(1);
         }
 
         const agent = new Agent({
           provider: options.provider,
           apiKey: llmApiKey,
           baseURL: options.llmBaseUrl,
+          sandboxType: options.sandbox,
+          sandboxMode: options.sandboxMode,
+          sandboxRoot: options.sandboxRoot,
+          sandboxAllowNet: options.sandboxAllowNet,
         });
```

`server` 子命令同样追加 4 个选项，并在 `startServer({...})` 调用中透传：

```diff
       provider: options.provider,
       llmApiKey: llmApiKey,
       llmBaseURL: options.llmBaseUrl,
+      sandboxType: options.sandbox,
+      sandboxMode: options.sandboxMode,
+      sandboxRoot: options.sandboxRoot,
+      sandboxAllowNet: options.sandboxAllowNet,
     });
```

### 9.11 修改：`src/server.ts`

```diff
 export interface ServerConfig {
   port: number;
   host: string;
   apiKey: string;
   defaultTimeout: number;
-  /** Maximum concurrent tasks */
+  /** Maximum concurrent tasks（2C2G 部署建议为 1） */
   maxConcurrent: number;
   provider: string;
   llmApiKey: string;
   llmBaseURL?: string;
+  /** 沙箱后端类型 */
+  sandboxType?: SandboxType;
+  /** 沙箱执行模式 */
+  sandboxMode?: SandboxMode;
+  /** conversation workspace 根目录 */
+  sandboxRoot?: string;
+  /** 是否允许沙箱内联网 */
+  sandboxAllowNet?: boolean;
 }
```

```diff
   const agent = new Agent({
     provider: config.provider,
     apiKey: config.llmApiKey,
     baseURL: config.llmBaseURL,
     enableMemory: true,
+    sandboxType: config.sandboxType,
+    sandboxMode: config.sandboxMode,
+    sandboxRoot: config.sandboxRoot,
+    sandboxAllowNet: config.sandboxAllowNet,
   });
```

`/health` 暴露当前沙箱配置，便于部署后确认是否真的启用了隔离：

```diff
   app.get('/health', (_req: Request, res: Response) => {
     const status = concurrencyManager.getStatus();
     res.json({
       status: 'ok',
       running: status.running,
       queued: status.queued,
       maxConcurrent: config.maxConcurrent,
+      sandbox: {
+        type: config.sandboxType ?? 'auto',
+        mode: config.sandboxMode ?? 'command',
+        allowNet: config.sandboxAllowNet ?? false,
+      },
     });
   });
```

### 9.12 修改：`src/tools-schema.ts`

让模型知道沙箱的约束，减少无效尝试（如试图后台起服务）：

```diff
       name: "bash",
       description:
-        "Execute a bash command. Use for system operations, git commands, running scripts, installing packages, etc. Prefer file_read/file_write/file_edit for file operations.",
+        "Execute a bash command inside an isolated sandbox. The working directory is /workspace; " +
+        "files there persist across commands within one task, but environment variables, shell " +
+        "state, and background processes do not. Network access is disabled by default. " +
+        "Prefer file_read/file_write/file_edit for file operations.",
```

```diff
       name: "python",
       description:
-        "Execute Python code. Use for calculations, data processing, JSON manipulation, string formatting, etc.",
+        "Execute Python code inside an isolated sandbox. The script runs from /workspace; " +
+        "files written there persist across commands within one task. Network access is " +
+        "disabled by default.",
```

### 9.13 单元测试

```ts
// test/sandbox/scope.test.ts
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SandboxScope } from '../../src/sandbox/scope';

describe('SandboxScope', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-scope-'));

  it('为每个 conversation 建立独立的 workspace', () => {
    const scope = new SandboxScope({ root, keepWorkspace: false });
    const ws = scope.begin('conv-a');
    expect(ws).toBe(path.join(root, 'conv-a', 'workspace'));
    expect(fs.existsSync(ws)).toBe(true);
    scope.end('conv-a');
    expect(fs.existsSync(path.join(root, 'conv-a'))).toBe(false);
  });

  it('拒绝越界路径', () => {
    const scope = new SandboxScope({ root, keepWorkspace: false });
    const ws = scope.begin('conv-b');
    expect(() => scope.resolveInside(ws, '../../etc/passwd')).toThrow(/路径越界/);
    scope.end('conv-b');
  });

  it('无状态：并发 begin 不互相污染', () => {
    const scope = new SandboxScope({ root, keepWorkspace: false });
    const wsA = scope.begin('conv-a');
    const wsB = scope.begin('conv-b');
    // begin 只返回路径、不保存状态，因此 B 的建立不会改变 A 的返回值
    expect(wsA).toBe(path.join(root, 'conv-a', 'workspace'));
    expect(wsB).toBe(path.join(root, 'conv-b', 'workspace'));
    scope.end('conv-a');
    scope.end('conv-b');
  });

  it('keepWorkspace 时 end 不删除', () => {
    const scope = new SandboxScope({ root, keepWorkspace: true });
    const ws = scope.begin('conv-c');
    scope.end('conv-c');
    expect(fs.existsSync(ws)).toBe(true);
    fs.rmSync(path.join(root, 'conv-c'), { recursive: true, force: true });
  });
});
```

```ts
// test/sandbox/resolve.test.ts
import { loadSandboxSettings, resolveSandbox } from '../../src/sandbox';

it('direct 后端始终可用', async () => {
  const settings = loadSandboxSettings({ type: 'direct' });
  await expect(resolveSandbox(settings)).resolves.toMatchObject({ name: 'direct' });
});

it('显式指定不可用后端时抛错而非降级', async () => {
  const settings = loadSandboxSettings({ type: 'bwrap' });
  const available = await resolveSandbox(loadSandboxSettings({ type: 'bwrap' }))
    .then(() => true)
    .catch(() => false);
  if (!available) {
    await expect(resolveSandbox(settings)).rejects.toThrow(/not available/);
  }
});

it('auto 模式在全不可用时回退 direct', async () => {
  const settings = loadSandboxSettings({ type: 'auto' });
  await expect(resolveSandbox(settings)).resolves.toBeDefined();
});
```

`buildSafeEnv()` 的断言（`src/tools.ts` 私有方法，可通过子类或导出为工具函数便于测试）：

```ts
it('过滤敏感环境变量', () => {
  process.env.LLM_API_KEY = 'sk-should-not-leak';
  const env = buildSafeEnv();           // 建议导出为模块级函数
  expect(JSON.stringify(env)).not.toContain('sk-should-not-leak');
});
```

集成测试（沙箱内断网、只读、workspace 可写）见 [14.2 节](#142-集成测试需-bwrap)。

### 9.14 落地与验证顺序

```mermaid
flowchart LR
    S1["1. types + scope<br/>+ direct"] --> S2["2. tools.ts 接入<br/>确保 direct 行为等价"]
    S2 --> S3["3. bwrap 后端<br/>+ 集成测试"]
    S3 --> S4["4. cli / server<br/>选项透传"]
    S4 --> S5["5. 部署验证<br/>systemd + 反代"]
```

```bash
# 编译与测试
npm run build
npx jest test/sandbox

# 行为等价性验证（direct 模式应与改造前一致）
MINICLAW_SANDBOX=direct miniclaw execute --llm-api-key "$LLM_API_KEY" "echo hello && pwd"

# 隔离验证（以下三条应失败）
MINICLAW_SANDBOX=bwrap miniclaw execute --llm-api-key "$LLM_API_KEY" "curl -m 3 https://example.com"
MINICLAW_SANDBOX=bwrap miniclaw execute --llm-api-key "$LLM_API_KEY" "cat /etc/passwd"
MINICLAW_SANDBOX=bwrap miniclaw execute --llm-api-key "$LLM_API_KEY" "touch /usr/local/x"

# 隔离验证（以下两条应成功，且第二条能读到第一条写的文件）
MINICLAW_SANDBOX=bwrap miniclaw execute --llm-api-key "$LLM_API_KEY" "echo hi > /workspace/a.txt"
MINICLAW_SANDBOX=bwrap miniclaw execute --llm-api-key "$LLM_API_KEY" "cat /workspace/a.txt"

# 后端可用性确认
curl -s -H "Authorization: Bearer $MINICLAW_API_KEY" http://127.0.0.1:3000/health | jq .sandbox
```

---

## 10. 配置与 CLI

### 10.1 CLI 选项

```bash
# 单任务执行
miniclaw execute "分析 /workspace 下的日志" \
  --provider deepseek \
  --llm-api-key "$LLM_API_KEY" \
  --sandbox bwrap

# 服务器模式
miniclaw server \
  -k "$MINICLAW_API_KEY" \
  --provider deepseek \
  --llm-api-key "$LLM_API_KEY" \
  --sandbox bwrap \
  --sandbox-mode command \
  --sandbox-root /var/lib/miniclaw/sandbox \
  -c 1
```

### 10.2 环境变量

| 变量 | 默认 | 说明 |
|------|------|------|
| `MINICLAW_SANDBOX` | `auto` | `auto` / `bwrap` / `docker` / `direct` |
| `MINICLAW_SANDBOX_MODE` | `command` | `command` / `persistent` |
| `MINICLAW_SANDBOX_ROOT` | `/tmp/miniclaw-sandbox` | 每 conversation 的 workspace 根目录 |
| `MINICLAW_SANDBOX_KEEP_WORKSPACE` | `false` | 任务结束后是否保留 workspace |
| `MINICLAW_SANDBOX_MEMORY_MB` | `512` | 单任务内存上限 |
| `MINICLAW_SANDBOX_CPU_PERCENT` | `100` | 单任务 CPU 配额 |
| `MINICLAW_SANDBOX_MAX_PROCS` | `64` | 单任务进程数上限 |
| `MINICLAW_SANDBOX_ALLOW_NET` | `false` | 是否允许沙箱内联网 |

### 10.3 配置优先级

`CLI 参数` → `环境变量` → `miniclaw.json` → `内置默认值`

---

## 11. 远程部署

### 11.1 部署拓扑

```mermaid
graph TB
    U["远程客户端"] -->|"HTTPS + Bearer"| RP["Caddy / Nginx<br/>TLS 终止 · 限流 · IP 白名单"]
    RP -->|"HTTP 127.0.0.1:3000"| MC

    subgraph SRV["Ubuntu 24.04 · 2C / 2G"]
        subgraph MC["miniclaw.service（User=miniclaw）"]
            N["Node 进程<br/>MemoryMax=1.5G"]
        end
        subgraph SBX["沙箱执行区"]
            BW1["bwrap + task-1<br/>--unshare-net"]
            BW2["bwrap + task-2<br/>--unshare-net"]
        end
        EXT["web_search / web_fetch<br/>（宿主执行，允许联网）"]
        DIR["/var/lib/miniclaw/sandbox/"]
    end

    N -->|"execFile(bwrap)"| BW1
    N -->|"execFile(bwrap)"| BW2
    N -->|"自身网络"| EXT
    BW1 -.->|"读写"| DIR
    BW2 -.->|"读写"| DIR
```

### 11.2 systemd 单元

```ini
# /etc/systemd/system/miniclaw.service
[Unit]
Description=Miniclaw AI Agent Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=miniclaw
Group=miniclaw
WorkingDirectory=/opt/miniclaw
EnvironmentFile=/etc/miniclaw/miniclaw.env

ExecStart=/usr/bin/node /opt/miniclaw/dist/cli.js server \
  --host 127.0.0.1 --port 3000 \
  --provider deepseek --sandbox bwrap -c 1

# 资源兜底（外层）
MemoryHigh=1.2G
MemoryMax=1.5G
CPUQuota=200%
TasksMax=512

# 系统加固
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
PrivateDevices=true
ReadWritePaths=/var/lib/miniclaw

Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

> 若使用 `systemd-run --scope` 做每命令 cgroup 限制，需加 `Delegate=yes` 并确保 `miniclaw` 用户有 cgroup 委派权限；否则退回 `prlimit` 方案。

### 11.3 反向代理（Caddy 示例）

```caddyfile
agent.example.com {
    encode zstd gzip

    rate_limit {
        zone agent {
            key {remote_host}
            events 30
            window 1m
        }
    }

    # 可选：IP 白名单
    # @blocked not remote_ip 203.0.113.0/24
    # respond @blocked 403

    reverse_proxy 127.0.0.1:3000 {
        flush_interval -1
        transport http {
            read_timeout 300s
            write_timeout 300s
        }
    }
}
```

### 11.4 权限与目录准备

```bash
# 创建专用非 root 用户
sudo useradd --system --create-home --shell /usr/sbin/nologin miniclaw

# 安装 bubblewrap
sudo apt update && sudo apt install -y bubblewrap

# 沙箱根目录
sudo install -d -o miniclaw -g miniclaw -m 0750 /var/lib/miniclaw/sandbox
sudo install -d -o miniclaw -g miniclaw -m 0750 /etc/miniclaw

# 验证非特权 namespace 可用
sudo -u miniclaw bwrap --ro-bind /usr /usr --ro-bind /lib /lib \
  --ro-bind /lib64 /lib64 --unshare-net -- /bin/bash -c 'echo ok'
```

### 11.5 部署检查清单

- [ ] `bwrap --version` 可用，`miniclaw` 用户可非特权运行
- [ ] 内核 `kernel.unprivileged_userns_clone=1`（Ubuntu 默认满足）
- [ ] 服务以非 root 用户运行
- [ ] `MINICLAW_API_KEY`、`LLM_API_KEY` 仅存于 `EnvironmentFile`（`chmod 600`）
- [ ] 沙箱默认断网已验证（沙箱内 `curl` 失败）
- [ ] 外部仅暴露 HTTPS，3000 端口仅监听 `127.0.0.1`
- [ ] `maxConcurrent=1`（或按内存预算计算）
- [ ] 日志中可见每次执行的 `backend` 字段

---

## 12. 安全模型与威胁分析

### 12.1 信任边界

```mermaid
graph LR
    subgraph TRUSTED["可信区"]
        CONF["配置 / API Key"]
        CODE["miniclaw 源码"]
    end
    subgraph SEMI["半可信"]
        LLM["LLM 输出"]
    end
    subgraph UNTRUSTED["不可信区"]
        CMD["模型生成的命令"]
        DATA["工具读到的外部数据<br/>（可能含提示注入）"]
    end

    CMD -->|"必须隔离"| BW["沙箱边界"]
    DATA -->|"可能影响"| LLM
    LLM --> CMD
```

### 12.2 威胁与缓解

| 威胁 | 现状 | bwrap 后 | 残余风险 |
|------|------|----------|----------|
| 读取 `/etc/passwd`、`~/.ssh` | 可读 | 不可见 | 低 |
| 读取 `.env` 中 API Key | 可读 | 不可见（env 已过滤） | 低 |
| 外传数据到外部服务器 | 可 | 断网阻断 | 低 |
| SSRF 打内网 | 可 | 断网阻断 | 低 |
| 篡改系统文件 | 可 | 只读挂载 | 低 |
| fork 炸弹 | 可 | `TasksMax` / `--nproc` | 低 |
| 内存耗尽打爆整机 | 可 | cgroup `MemoryMax` | 低 |
| 残留后台进程 | 可能 | `--die-with-parent` | 低 |
| 提权（capability） | 视用户 | `--cap-drop ALL` | 低 |
| 内核提权漏洞逃逸 | 存在 | 缩小攻击面但非绝对 | **中**（需及时更新内核） |
| 沙箱内 CPU 挖矿 | 可 | `CPUQuota` 限制速率 | 低 |
| 提示注入诱导越界 | 可 | 边界阻断动作 | 中（语义层面无法完全防） |
| `web_fetch` 抓取恶意网页 | 可 | 不变（宿主执行） | **中**（本期不改） |

### 12.3 明确不解决的问题

- **内核级逃逸**：namespace 隔离不等同虚拟化。极高威胁场景应使用 Firecracker / gVisor 或独立虚拟机。
- **提示注入的语义操纵**：沙箱限制“能做什么”，不限制“模型想做什么”，仍需人工审核与工作流约束。
- **web 工具的网络边界**：`web_search` / `web_fetch` 本期仍在宿主执行、可直连外网，SSRF 与出网过滤尚未纳入。
- **workspace 硬磁盘配额**：本期只提供 `RLIMIT_FSIZE` 单文件上限 + 软配额检查，不提供 XFS/btrfs project quota 或 tmpfs 硬配额。

---

## 13. 实施路线

```mermaid
graph LR
    P0["P0 地基<br/>Sandbox 接口<br/>DirectSandbox<br/>resolveSandbox"] --> P1["P1 核心隔离<br/>BubblewrapSandbox<br/>默认断网"]
    P1 --> P2["P2 资源与清理<br/>cgroup / prlimit<br/>conversation workspace<br/>env 白名单<br/>file_*/glob/grep 沙箱化"]
    P2 --> P3["P3 部署加固<br/>systemd 单元<br/>Caddy 反代<br/>maxConcurrent=1"]
    P3 --> P4["P4 可选增强<br/>DockerSandbox<br/>网络白名单审批<br/>web SSRF 过滤"]
```

### 13.1 阶段交付物

| 阶段 | 交付 | 验收标准 |
|------|------|----------|
| **P0** | `types.ts` / `direct.ts` / `index.ts`，`ToolExecutor` 注入改造 | 现有功能行为不变；测试全绿；`direct` 后端等价于改造前 |
| **P1** | `bubblewrap.ts`，`bash`/`python` 走 bwrap，默认 `--unshare-net` | 沙箱内无法访问网络；无法读取 `/etc/passwd`；可正常执行 `ls`/`python3` |
| **P2** | cgroup 或 prlimit 限制、conversation workspace、env 白名单、`file_*`/`glob`/`grep` 沙箱化 | 内存/进程数超限被终止；API Key 不出现在沙箱 env；任务结束目录被清理；文件/搜索工具仅能访问 workspace |
| **P3** | systemd 单元、Caddy 配置、部署文档 | 远程 HTTPS 可调用；服务重启自愈；`maxConcurrent` 生效 |
| **P4** | `DockerSandbox`、web 出网白名单审批 | 可选后端可切换；web 工具经审批/过滤后出网 |

### 13.2 P0 最小可用骨架

```ts
// src/sandbox/index.ts
import { Sandbox } from './types';
import { BubblewrapSandbox } from './bubblewrap';
import { DirectSandbox } from './direct';
import { logger } from '../logger';

const PRIORITY = ['bwrap', 'docker', 'direct'] as const;

export async function resolveSandbox(pref = process.env.MINICLAW_SANDBOX || 'auto'): Promise<Sandbox> {
  if (pref === 'direct') return new DirectSandbox();

  const candidates: Array<() => Sandbox> = [];
  if (pref === 'bwrap') candidates.push(() => new BubblewrapSandbox());
  else if (pref === 'docker') candidates.push(() => new DockerSandbox());
  else candidates.push(() => new BubblewrapSandbox(), () => new DockerSandbox());

  for (const make of candidates) {
    const sb = make();
    if (await sb.isAvailable()) {
      logger.info(`[Sandbox] Using backend: ${sb.name}`);
      return sb;
    }
    if (pref !== 'auto') {
      throw new Error(`Sandbox backend "${pref}" is not available on this system`);
    }
  }

  logger.warn('[Sandbox] No isolation backend available; falling back to direct execution. ' +
              'Commands will run with host privileges.');
  return new DirectSandbox();
}
```

---

## 14. 测试策略

### 14.1 单元测试

| 用例 | 预期 |
|------|------|
| `resolveSandbox('direct')` | 返回 `DirectSandbox` |
| `resolveSandbox('bwrap')` 且 bwrap 缺失 | 抛错 |
| `resolveSandbox('auto')` 且全部缺失 | 返回 `DirectSandbox` 并 WARN |
| `buildSafeEnv()` | 不含 `LLM_API_KEY` / `MINICLAW_API_KEY` |
| hostWorkspace 规范化 | `../../etc` 被拒绝 |
| 输出超限 | `truncated=true` |
| 超时 | `timedOut=true`，进程被终止 |

### 14.2 集成测试（需 bwrap）

```ts
// 断网验证
const r = await sandbox.run({ command: 'curl -m 2 https://example.com', network: false });
expect(r.exitCode).not.toBe(0);

// 文件系统只读验证
const w = await sandbox.run({ command: 'touch /usr/bin/evil && echo ok' });
expect(w.exitCode).not.toBe(0);

// 宿主敏感文件不可见
const p = await sandbox.run({ command: 'cat /etc/shadow' });
expect(p.exitCode).not.toBe(0);

// 工作目录可写
const ok = await sandbox.run({ command: 'echo hi > /workspace/a.txt && cat /workspace/a.txt' });
expect(ok.stdout.trim()).toBe('hi');

// 进程隔离
const ps = await sandbox.run({ command: 'ps -e | wc -l' });
expect(Number(ps.stdout.trim())).toBeLessThan(5);
```

### 14.3 手工验证脚本

```bash
# 沙箱内应失败
miniclaw execute --sandbox bwrap "curl -m 3 https://example.com"
miniclaw execute --sandbox bwrap "cat /etc/passwd"
miniclaw execute --sandbox bwrap "touch /usr/local/x"

# 沙箱内应成功
miniclaw execute --sandbox bwrap "echo hello && pwd"
miniclaw execute --sandbox bwrap "python3 -c 'print(sum(range(10)))'"
```

---

## 15. 风险与待决事项

### 15.1 风险

| 风险 | 影响 | 缓解 |
|------|------|------|
| 内核禁用 user namespace | bwrap 不可用 | 探测后降级并 WARN；文档说明启用方法 |
| systemd-run 委派权限配置复杂 | P2 落地受阻 | 默认走 `prlimit` 简化方案 |
| 2G 内存下并发仍偏高 | OOM | 默认 `maxConcurrent=1`，文档明确预算表 |
| 沙箱内缺少常用工具（jq、git） | 任务失败 | 文档列出可用命令；必要时 `--ro-bind` 补充只读路径 |
| 用户误开 `direct` 以为已隔离 | 安全误判 | 启动日志醒目 WARN；`/health` 暴露当前后端 |

### 15.2 待决事项

| # | 问题 | 选项 | 建议 |
|---|------|------|------|
| 1 | 是否把 `file_*` 工具也纳入沙箱 | (a) 保持宿主 + 路径白名单 (b) 全量映射进沙箱 | 已定 (b)：file_*/glob/grep 全部沙箱化 |
| 2 | 网络策略是否需要白名单 | (a) 全断网 (b) 按域名白名单放行 | 先 (a)，确有需求再加 |
| 3 | `SystemPrompt` 是否提示“你在沙箱内” | (a) 提示 (b) 不提示 | 建议 (a)，可减少无效尝试 |
| 4 | 沙箱内是否保留 `/tmp` 持久化 | (a) tmpfs（不持久） (b) 映射 hostWorkspace | 建议 (a) |
| 5 | 后端选择在 server 多请求间是否共享 | (a) 全局单例 (b) 每请求 | command 后端可共享 (a)；persistent 按 per-task 作用域隔离 |
| 6 | 是否在 P2 提供 `persistent` 执行模式 | (a) 仅 `command` (b) 两者都支持 | 建议 (b)，`command` 保持默认 |
| 7 | conversation 结束后是否保留 workspace | (a) 一律清理 (b) 按 `KEEP_WORKSPACE` 保留 | 建议 (b)，默认清理 |

---

## 16. 附录

### 16.1 参考实现

| 项目 | 参考点 |
|------|--------|
| [bubblewrap](https://github.com/containers/bubblewrap) | namespace 隔离原语与参数语义 |
| Claude Code 沙箱文档 | Linux 上 bwrap 的只读挂载 + 断网实践 |
| OpenAI Codex CLI | 可插拔 sandbox runtime 接口设计 |
| [Pi containerization 文档](https://github.com/earendil-works/pi/blob/main/docs/containerization.md) | 整进程容器化 vs 工具级隔离的取舍 |

### 16.2 术语表

| 术语 | 含义 |
|------|------|
| namespace | Linux 内核隔离机制，将进程视图按类别隔离（mount/net/pid/ipc/uts/user） |
| cgroup | Linux 内核资源控制组，用于限制 CPU/内存/进程数 |
| capability | Linux 细粒度特权单位，`--cap-drop ALL` 即丢弃全部 |
| seatbelt | macOS 的沙箱策略机制（sandbox-exec） |
| microVM | 微虚拟机，硬件虚拟化隔离，启动约百毫秒 |

### 16.3 相关文档

- [`sandbox-code-walkthrough.md`](./sandbox-code-walkthrough.md) — 本设计的代码导读（通俗版，逐段对照）
- [`architecture-design.md`](./architecture-design.md) — 整体架构
- [`design-analysis.md`](./design-analysis.md) — 设计分析
- [`phase-7-design.md`](./phase-7-design.md) — 学习系统设计