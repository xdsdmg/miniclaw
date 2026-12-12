# 沙箱能力测试结果

**日期：** 2026-12-12
**对应文档：** `docs/sandbox-test-plan.md`
**被测代码：** `src/sandbox/*`、`src/tools.ts`（HEAD `f8deb3d`，含路线 B 分帧改造）

---

## 1. 测试环境

| 项 | 值 |
|----|-----|
| 操作系统 | Linux（**WSL2**，`5.15.167.4-microsoft-standard-WSL2`，x86_64） |
| Node.js | v24.22.1 |
| bubblewrap | 0.9.0 |
| prlimit | util-linux 2.39.3 |
| coreutils | mktemp / base64 9.4（GNU） |

> ⚠️ 注意：设计文档 `docs/sandbox-design.md` 的目标部署环境是 **Ubuntu 24.04**，而本机是 **WSL2**。二者在内核 namespace 支持上有差异（见 §5 问题 1/2）。

## 2. 测试方法

1. **后端实测**：用 `npm run build` 编译产物（`dist/`），通过 Node 脚本直接调用 `DirectSandbox` / `BubblewrapSandbox` / `BubblewrapPersistentSandbox` / `SandboxScope` / `loadSandboxSettings` / `resolveSandbox` / `buildSafeEnv` / `isPrivateIp` / `validateWebUrl` 等真实实现。
2. **单元测试**：`npx jest test/sandbox test/tools`（`parsePersistentFrame` 帧解析 + `glob` 路径穿越回归）。
3. **结果记录**：每项断言 PASS/FAIL，附带关键输出（退出码、错误信息）。

---

## 3. 结果汇总

| 类别 | 通过 | 失败 | 备注 |
|------|------|------|------|
| 配置装配 / 纯函数 | 14 | 0 | |
| DirectSandbox | 6 | 0 | |
| BubblewrapSandbox（command） | 10 | 1 | 失败项为 `network:true` 域名解析（见问题 3） |
| BubblewrapPersistentSandbox | 10 | 0 | |
| 单元测试（jest） | 13 | 0 | `parsePersistentFrame` 11 + `glob` 2 |
| **合计** | **53** | **1** | |

> bwrap 相关用例在 WSL2 上需将 `maxProcesses` 调高到 1024 才能运行（默认 64 会破坏 bwrap，见问题 2）。上表 bwrap/persistent 结果为「调高 maxProcesses 后」的实测值。

---

## 4. 明细结果

### 4.1 配置装配 / 纯函数 ✅ 14/14

| 用例 | 结果 | 说明 |
|------|------|------|
| `loadSandboxSettings` 默认值 | PASS | type=auto, mode=command, memoryLimit=512MiB |
| `loadSandboxSettings` 显式覆盖 | PASS | direct/persistent/allowNet 生效 |
| `resolveSandbox(auto)` | PASS | 选中 bwrap |
| `resolveSandbox(direct)` | PASS | 强制 direct |
| `SandboxScope.begin` | PASS | 建 workspace，conversationId 清洗 |
| `SandboxScope.resolveInside` 拒绝 `../` | PASS | |
| `SandboxScope.resolveInside` 拒绝绝对路径 | PASS | |
| `SandboxScope.end` 清理 | PASS | |
| `buildSafeEnv` 不含密钥 | PASS | 无 LLM_API_KEY/MINICLAW_API_KEY |
| `isPrivateIp` 内网/元数据 | PASS | 10/127/169.254/192.168/172.16/100.64/::1/fd/fe80 共 9 个 |
| `isPrivateIp` 公网 | PASS | 8.8.8.8 / 1.1.1.1 不误判 |
| `validateWebUrl` 拦元数据 | PASS | 169.254.169.254 被拒 |
| `validateWebUrl` 拦 file 协议 | PASS | |
| `validateWebUrl` 放行 https | PASS | example.com |

### 4.2 DirectSandbox ✅ 6/6

| 用例 | 结果 | 说明 |
|------|------|------|
| echo | PASS | exit=0，backend=direct |
| 退出码透传 | PASS | exit 3 → exitCode=3 |
| 超时 | PASS | timedOut=true |
| 输出截断 | PASS | truncated=true |
| 危险命令黑名单 | PASS | `sudo ls` 被拦截 |
| env 替换语义 | PASS | 不继承宿主密钥 |

### 4.3 BubblewrapSandbox（command）⚠️ 10/11

| 用例 | 结果 | 说明 |
|------|------|------|
| echo + pwd | PASS | pwd=/workspace |
| 系统目录只读 | PASS | `touch /usr/bin/evil` 失败 |
| /etc/passwd 不可见 | PASS | 读不到 root |
| workspace 可写 | PASS | 写入并读回成功 |
| 默认断网 | PASS | curl 失败 |
| **开网 network=true** | **FAIL** | http=000, exit=6（无法解析域名，见问题 3） |
| PID 隔离 | PASS | `ps -e` 仅 5 个进程 |
| 超时 | PASS | timedOut=true |
| 输出截断 | PASS | truncated=true |
| RLIMIT_FSIZE 单文件限制 | PASS | dd 写大文件被 SIGXFSZ（rc=153） |
| RLIMIT_AS 内存限制 | PASS | python 分配 80MB 被限制（rc=1） |

### 4.4 BubblewrapPersistentSandbox ✅ 10/10

| 用例 | 结果 | 说明 |
|------|------|------|
| open + 握手 | PASS | `send('true')` exit=0 |
| cd 状态持久化 | PASS | `cd /tmp && pwd` 后 `pwd` 仍为 /tmp |
| export 变量持久化 | PASS | `MCL_FOO=bar` 后续可见 |
| **回归：输出含 `__MCL_END__:99`** | PASS | exit=0，原文完整返回（路线 B 修复生效） |
| 回归：多行输出 | PASS | `a\nb\nc` 完整还原 |
| 并发保护 | PASS | 第二次 send 被拒 |
| 超时判脏 | PASS | timeout 后 dirty |
| 二进制 NUL 输出 | PASS | `h\0i` 字节精确 |
| 输出洪泛 | PASS | `yes` 超时判脏 |

### 4.5 单元测试（jest）✅ 13/13

- `test/sandbox/persistent-framing.test.ts`：11 用例（完整帧/空帧/半帧/多帧/标记碰撞/非行首/协议错误/精确截断/NUL/垃圾前缀）
- `test/tools/glob.test.ts`：2 用例（`..` 逃逸拒绝 + 合法 pattern 拼接）

---

## 5. 发现的问题

### 问题 1（严重）：`isAvailable()` 探测不足，无法感知「bwrap 建不了 namespace」

**现象**：`BubblewrapSandbox.isAvailable()` 只执行 `bwrap --version`，而 WSL2 上二进制存在但创建 namespace 会失败：

```
bwrap: Creating new namespace failed: Resource temporarily unavailable
```

**后果**：`resolveSandbox(auto)` 会选中 bwrap，随后**每条命令都失败**，且不会自动降级到 direct——与「不可用则回退」的设计意图相悖。

**根因**：`isAvailable()` 只探「命令是否存在」，没探「能否真正隔离」。实测 `unshare -m/-u/-p` 在 WSL2 上被拒（`Operation not permitted`），仅 `unshare -U`（user ns）可用。

**建议**：`isAvailable()` 应实际试跑一次最小隔离命令（含 `--unshare-*` 的完整 argv，如 `bwrap --unshare-pid -- /bin/true`），失败即判不可用。

### 问题 2（严重）：默认 `maxProcesses=64`（RLIMIT_NPROC）破坏 bwrap

**现象**：`wrapWithLimits` 默认给 bwrap 套 `prlimit --nproc=64`，在 WSL2 上导致：

```
bwrap: Creating new namespace failed: Resource temporarily unavailable
```

**实测阈值**：`--nproc ≤ 256` 失败，`≥ 512` 成功（本机当前用户进程数 42）。

**后果**：默认配置下，bwrap 后端在 WSL2 上完全不可用。

**更深层问题**：Linux 的 `RLIMIT_NPROC` 对非 root 进程是 **per-UID（按用户）** 而非 per-namespace，因此它并不能真正把 fork 炸弹限制在沙箱内（沙箱内 fork 炸弹会消耗整个用户的进程配额）。

**建议**：fork-bomb 隔离改用 cgroup `pids.max`（真正 per-sandbox）；`maxProcesses` 默认值需在目标平台实测，或至少在 `isAvailable()` 里覆盖到带 `prlimit --nproc` 的完整启动路径。

### 问题 3（高）：`network:true` 无法解析域名，`web_fetch` 实际不可用

**现象**：开网后 `curl https://example.com` 返回 `exit=6`（`Could not resolve host`）。

**根因**：`SYSTEM_RO_BINDS` 只挂载了 `/etc/alternatives`、`/etc/ld.so.cache`、`/etc/ssl`、`/etc/ca-certificates`，**缺少 `/etc/resolv.conf`、`/etc/nsswitch.conf`、`/etc/hosts`**。沙箱内 `getent`/`curl` 无法解析域名。

**后果**：`web_fetch`（走 `curl` + `network:true`）对任何域名都会失败，只有直连 IP 才能通。

**建议**：网络开启时补充只读挂载 DNS 配置（如 `/etc/resolv.conf`、`/etc/hosts`、`/etc/nsswitch.conf`，或 systemd-resolved 的 `/run/systemd/resolve/stub-resolv.conf`）。

---

## 6. 结论

| 维度 | 结论 |
|------|------|
| 分帧协议（路线 B） | ✅ 验证通过：`__MCL_END__` 混入输出、多行、二进制、`cd`/`export` 持久化均正常 |
| direct 后端 | ✅ 功能完整，黑名单/env 替换/超时/截断均生效 |
| bwrap command 后端 | ⚠️ 隔离能力正确，但受问题 2 影响需调高 `maxProcesses`；`network:true` 受问题 3 影响 |
| persistent 后端 | ✅ 功能完整（在调高 `maxProcesses` 前提下） |
| 资源限制 | ✅ `--as`/`--fsize` 生效；`--nproc` 存在平台问题（问题 2） |
| 自动降级 | ❌ 失效：bwrap 不可用时不会回退 direct（问题 1） |

**建议处理优先级**：问题 1 → 问题 2 → 问题 3。其中问题 1、2 直接导致「默认配置在 WSL2 上沙箱完全不可用」，问题 3 导致 `web_fetch` 不可用。
