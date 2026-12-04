# Miniclaw 沙箱代码导读（通俗版）

**版本:** 1.0
**日期:** 2026-03-27
**状态:** Draft
**定位:** 配套 [`sandbox-design.md`](./sandbox-design.md) 的**阅读指南**，不重复设计决策，只解释"代码为什么这么写"。
**适用读者:** 第一次读 `src/sandbox/` 代码、对 Linux 内核机制不熟悉的开发者。

---

## 目录

1. [读代码前的三句话](#1-读代码前的三句话)
2. [代码地图](#2-代码地图)
3. [与内核协作的完整时序](#3-与内核协作的完整时序)
4. [逐段对照：BubblewrapSandbox](#4-逐段对照bubblewrapsandbox)
5. [三个最巧妙的机制](#5-三个最巧妙的机制)
6. [三个数据通道](#6-三个数据通道)
7. [能力边界：能防什么、不能防什么](#7-能力边界能防什么不能防什么)
8. [persistent 模式怎么读](#8-persistent-模式怎么读)
9. [三个"代码里看不出来"的顺序](#9-三个代码里看不出来的顺序)
10. [术语小抄](#10-术语小抄)
11. [延伸阅读](#11-延伸阅读)

---

## 1. 读代码前的三句话

整个 `src/sandbox/` 可以用"**住户给物业递装修清单**"来理解：

| 角色 | 现实中的类比 | 代码里是谁 |
|------|------------|-----------|
| 住户 | 想用一个隔离房间，但自己没权力改造大楼 | `Node` / `miniclaw` |
| 清单 | 写清"哪个房间能开门、哪个柜子能开锁" | `argv` 数组 |
| 施工队长 | 照着清单去干活，但真正操作要物业批 | `bwrap` 进程 |
| 物业 | 唯一真正有权限改大楼结构的人 | **Linux 内核** |

由此得到三句话，后面所有代码都建立在这上面：

1. **这个类不干活**，它只写清单（`buildArgv`）和翻译回话（`toResult`）。
2. **活是内核干的**，`bwrap` 只是把清单翻译成一串内核指令。
3. **安全性不来自代码判断**，来自"清单一旦交给内核，就由内核强制执行"。

因此 `ToolExecutor` 里不需要"这个命令危险吗"的判断——安全检查退化为一份可静态审计的参数清单。这是理解整个设计的关键。

---

## 2. 代码地图

```mermaid
graph TB
    T["types.ts<br/>接口 + 默认值"]
    S["scope.ts<br/>conversation workspace"]
    D["direct.ts<br/>宿主直连（无隔离兜底）"]
    B["bubblewrap.ts<br/>核心后端"]
    I["index.ts<br/>配置装配 + 后端选择"]
    TE["tools.ts<br/>ToolExecutor"]

    TE --> I
    TE --> S
    I --> B
    I --> D
    B -.-> T
    D -.-> T
    S -.-> T
```

| 文件 | 先读它，因为… |
|------|--------------|
| `types.ts` | 定义了 `Sandbox` 契约与 `SANDBOX_DEFAULTS` 默认值，是其他所有文件的共同语言 |
| `scope.ts` | 解释"沙箱里那个可写目录"到底在宿主哪个位置 |
| `direct.ts` | 是改造前的原始逻辑，读它就知道这次改造"动了什么" |
| `bubblewrap.ts` | 核心，第 4 节逐段讲 |
| `index.ts` | 环境变量怎么变成配置、后端怎么选 |

---

## 3. 与内核协作的完整时序

从 `execFileAsync('bwrap', argv)` 开始，内核侧的链条是：

```mermaid
graph LR
    A["Node 用户态<br/>buildArgv 拼字符串"] -->|"execve"| B["bwrap 进程<br/>解析 argv"]
    B -->|"clone(CLONE_NEW*)"| C["内核建立命名空间<br/>← 隔离在这一刻发生"]
    C --> D["bwrap 子进程<br/>在 ns 内执行 mount"]
    D --> E["capset<br/>丢弃全部权限"]
    E -->|"execve /bin/bash"| F["沙箱内命令<br/>零特权运行"]
    F -->|"管道回传"| G["Node 用户态<br/>toResult 归一化"]
```

| 阶段 | 谁在动 | 内核操作 | 此时隔离状态 |
|------|--------|----------|-------------|
| 0 | Node | `fork()` + `execve('/usr/bin/bwrap')` | ❌ 完全无隔离 |
| 1 | bwrap | 解析 argv，构造挂载操作链表 + namespace 标志位 | ❌ 仍在宿主 ns |
| 2 | bwrap | `clone(CLONE_NEWUSER \| CLONE_NEWNS \| CLONE_NEWPID \| …)` | ✅ **隔离建立** |
| 3 | 父子同步 | 父进程写 `/proc/<pid>/uid_map`、`gid_map` | 半完成 |
| 4 | bwrap 子进程 | `mount("/", MS_REC\|MS_PRIVATE)` 关闭挂载传播 | ✅ |
| 5 | bwrap 子进程 | 按序执行挂载：`--ro-bind` / `--bind` / `--proc` / `--dev` / `--tmpfs` | ✅ |
| 6 | bwrap 子进程 | `capset()` 丢弃全部 capability | ✅ 权限已降 |
| 7 | bwrap 子进程 | `prctl(PR_SET_PDEATHSIG)`、`setsid()` | ✅ |
| 8 | bwrap 子进程 | `execve('/bin/bash', ['-c', command])` | ✅ 命令在沙箱内跑 |
| 9 | Node | 读管道 → `close` → `toResult()` | ✅ 随进程退出销毁 |

三个值得记住的点：

- **隔离的"奇点"是第 2 步的 `clone()`**。在此之前一切都在宿主视图里；`clone` 返回的瞬间，子进程已站在新的挂载表、PID 空间、网络栈中。这是**原子切换**，不是渐进过程。
- **第 4 步的 `MS_PRIVATE` 常被忽略但很关键**。Linux 的 mount 默认是"共享传播"的，若不先设为 private，沙箱内的挂载**可能反向传播到宿主挂载表**。
- **第 5 步严格按 argv 顺序执行**。这是 `--dir` 必须写在 `--bind` 之前的原因。

---

## 4. 逐段对照：`BubblewrapSandbox`

### 4.1 `SYSTEM_RO_BINDS` —— 清单上"只能看不能改"的区域

```ts
const SYSTEM_RO_BINDS = [
  '/usr', '/bin', '/sbin', '/lib', '/lib64',
  '/etc/alternatives', '/etc/ld.so.cache',
  '/etc/ssl', '/etc/ca-certificates',
];
```

**大白话**：沙箱里要有这些目录才能跑命令（可执行文件、动态库、证书），但一个都不能改。

**为什么不偷懒直接挂 `/`？**

就像你想让客人用客厅，却把整栋楼的钥匙都给他——`/etc/passwd`、`~/.ssh`、项目的 `.env` 全在里面。`--ro-bind / /` 看着"只读很安全"，实际上等于没隔离：只读也能读走所有秘密。

**为什么还需要 `/etc/ld.so.cache` 这种怪东西？**

`ld.so.cache`（动态链接器缓存）相当于"公共库的索引目录"。缺了它，程序找不到 `libc.so` 就会报 `error while loading shared libraries`。`/etc/alternatives` 是 Debian/Ubuntu 特有的"软链接中转站"（比如 `python` 指向 `python3.12` 的那层跳转）。

代码里的 `fs.existsSync(p)` 是防护：不同系统目录结构不同（有的没有 `/lib64`），**让 bwrap 去挂一个不存在的目录，它会直接报错罢工**。

### 4.2 `isAvailable()` —— 先问"这栋楼让不让人改造"

```ts
async isAvailable(): Promise<boolean> {
  try {
    await execFileAsync('bwrap', ['--version'], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}
```

**大白话**：只跑一次 `bwrap --version`，能跑通就算可用。**没有任何隔离动作**，就是打个招呼。

最容易误解的地方：**"能跑"不等于"隔离生效"**。它只说明第一道门槛（程序装了）成立，后面两道（内核允许、参数正确）它管不了。所以设计文档特别注明"隔离效果要靠集成测试验证"。

三种"打招呼失败"的原因，第三种最坑：

| 原因 | 通俗解释 |
|------|---------|
| 没装 bubblewrap | 软件没装 |
| 内核关闭了非特权 user namespace | 物业规定"普通住户不许改造" |
| AppArmor 限制 | 物业加了门禁，得给 bwrap 单独登记 |

### 4.3 `run()` 前半段 —— 叫号

```ts
const hostWorkdir = opts.hostWorkspace ?? process.cwd();
fs.mkdirSync(hostWorkdir, { recursive: true, mode: 0o700 });
```

**大白话**：先把"沙箱里那个可写房间"在真实磁盘上建好。

`mode: 0o700` 是 Unix 权限写法，意思是"**只有我自己能进**"。多租户机器上，这是防止别的服务账户偷看你的任务产物。

> `0o700` 是八进制。三位数字分别代表"自己 / 同组 / 其他人"，4=读、2=写、1=执行。7 = 4+2+1 = 全能，0 = 什么都没有。

### 4.4 `run()` 后半段 —— 递清单时的四个关键参数

```ts
const { stdout, stderr } = await execFileAsync(file, args, {
  timeout: timeoutMs,
  killSignal: 'SIGKILL',
  maxBuffer: maxOutputBytes,
  env: { PATH: opts.env?.PATH ?? '/usr/local/bin:/usr/bin:/bin', ...opts.env },
});
```

这一小段信息密度最高，四个参数各有各的坑。

#### ① 为什么是 `execFile` 而不是 `exec`（安全要点，非风格问题）

| 方式 | 比喻 | 后果 |
|------|------|------|
| `exec(cmd)` | 你把话**转述**给传话人，传话人再喊给后厨 | 传话人（宿主 shell）会**擅自加工**：`$(危险命令)` 会在**进沙箱之前**被执行掉 |
| `execFile('bwrap', argv)` | 你直接把**书面清单**递过去 | 没人加工，清单原样送达 |

用 `exec` 的话，恶意命令会在**隔离建立之前**就跑完——沙箱白建。

> `exec` 内部是 `/bin/sh -c "你的命令"`；`execFile` 直接 `execve()`，跳过 shell 这一层。

#### ② `killSignal: 'SIGKILL'` 而不是默认的 `SIGTERM`

**大白话**：超时了要杀人，用哪种"通知"？

- `SIGTERM`（默认）= "**请你自行退出**"——礼貌，但对方可以装作没听见（程序能捕获、能忽略）
- `SIGKILL` = "**直接拔电源**"——不可捕获、不可忽略，必死

命令串里常有一层层嵌套的 shell 与子进程，礼貌通知未必传得到最里层。超时必须"一定消失"，只有 `SIGKILL` 敢保证。

> **信号(signal)** = 内核发给进程的"通知单"，大部分可自定义处理；`SIGKILL`(9) 与 `SIGSTOP` 是仅有的两个不能拦的。

#### ③ `maxBuffer` —— 水箱的最高水位线

**大白话**：命令输出会全部灌进内存。若模型执行 `yes`（无限打印）或 `cat /dev/urandom`，输出会瞬间吃光内存，整台 2G 服务器就挂了。

`maxBuffer` 就是水位线：超了，Node 直接杀进程，报 `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`。

#### ④ `env` —— "替换"而非"合并"，这是密钥防线

**大白话**：沙箱里能看到的**环境变量只由这里决定**，不继承 Node 自己的。

因为 `env` 是**整体替换**语义，`process.env` 里的 `LLM_API_KEY`、`MINICLAW_API_KEY` **物理上不存在于沙箱内**。哪怕提示注入让模型执行 `env` 再看结果，也只能看到 `PATH` 这类无关值。

反过来也意味着：**必须自己写 PATH**，否则沙箱里连 `ls` 都找不到。

### 4.5 `buildArgv()` —— 清单的六道菜

```mermaid
graph TB
    A["buildArgv()"] --> B["1 只读挂载<br/>--ro-bind"]
    A --> C["2 唯一可写<br/>--dir + --bind"]
    A --> D["3 伪文件系统<br/>--proc --dev --tmpfs"]
    A --> E["4 命名空间<br/>--unshare-pid/ipc/uts/net"]
    A --> F["5 安全加固<br/>--die-with-parent --new-session --cap-drop"]
    A --> G["6 命令<br/>--chdir -- /bin/bash -c"]
```

#### 第 1 道：只读挂载

```ts
for (const p of SYSTEM_RO_BINDS) {
  if (fs.existsSync(p)) argv.push('--ro-bind', p, p);
}
for (const m of opts.readOnlyMounts ?? []) {
  argv.push('--ro-bind', m.host, m.guest);
}
```

**大白话**：`--ro-bind 源 目标` = "把真实磁盘上这个文件夹，**以只读方式**接到房间里"。

> **bind mount（绑定挂载）** = 把一个已存在的目录"接"到另一个位置，而不是复制。两边看到的是**同一份数据**，改一边另一边也变。加只读就变成"只能看"。
>
> 生活比喻：**在两个房间之间开一扇门**。人还是那些人，房间还是那个房间，只是现在能走过去了。

**必须只读的理由**：否则一条命令就能把 `/usr/bin/sudo` 换成带后门的版本，留下持久化后门。

#### 第 2 道：唯一可写目录

```ts
argv.push('--dir', guest, '--bind', hostWorkdir, guest);
```

**大白话**：先 `--dir` 把房间里的 `/workspace` **建出来**，再用 `--bind` 把真实磁盘目录**接上去**（这次可写）。

**为什么两个都要？** `--bind` 是"往这个位置接东西"，位置得先存在——这就是"挂载之间的顺序有效"的意思。

#### 第 3 道：三个伪文件系统

```ts
argv.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
```

| 参数 | 大白话 | 不这么做会怎样 |
|------|--------|---------------|
| `--proc /proc` | 装一个**只有自己家户口本**的进程目录 | 沿用宿主 `/proc` → `ps` 能看到全部宿主进程，它们的**命令行里可能正好带着密钥** |
| `--dev /dev` | 只给必要的"插座"（`/dev/null`、`/dev/urandom`…） | 摸到 `/dev/sda`（整块硬盘）、`/dev/mem`（物理内存） |
| `--tmpfs /tmp` | 给一块**内存临时区**，断电即消失 | 能看到宿主 `/tmp` 里别人的文件 |

> **procfs** = 内核用"文件夹"形式把系统状态摆出来，`/proc/1234` 就是 1234 号进程的信息。
> **tmpfs** = 完全放在内存里的文件系统，速度快、不落盘，但**占的是内存**（会计入 cgroup 上限）。

#### 第 4 道：命名空间

```ts
argv.push('--unshare-pid', '--unshare-ipc', '--unshare-uts');
if (!opts.network) argv.push('--unshare-net');
```

> **namespace（命名空间）** = 给进程戴上一副 **VR 眼镜**。人还是同一个人，还在同一台机器上，但**看到的世界是定制过的**：只有自己的进程、自己的网络、自己的主机名。

| 开关 | 眼镜里看到的世界 | 防住什么 |
|------|-----------------|---------|
| `--unshare-pid` | 只有我自己的进程 | 无法 `ps` 宿主进程、无法 `kill` 它们 |
| `--unshare-ipc` | 没有和外界连通的"内部对讲机" | 切断共享内存、信号量这类**侧信道**（偷传数据的暗道） |
| `--unshare-uts` | 主机名是独立的 | 减少信息泄露；改主机名也不影响宿主 |
| `--unshare-net` | **路由器被拔了** | 外传数据、打内网(SSRF)、挖矿外连 |

断网有个细节：新网络空间里**只剩一个处于 down 状态的本地回环**（`127.0.0.1`），而且因为后面把权限都扔了（没有 `CAP_NET_ADMIN` 这把"网管钥匙"），**沙箱自己也打不开它**。所以连"起个本地服务测接口"都做不到——这正是 `persistent` 模式与 `network: true` 存在的理由。

#### 第 5 道：三把锁

```ts
argv.push('--die-with-parent', '--new-session', '--cap-drop', 'ALL');
```

**① `--die-with-parent`：爹死我也死**

给沙箱进程拴一根**连着父进程的绳子**，父进程一死，内核把沙箱整棵树一起收走。

> 背后是内核的 `PR_SET_PDEATHSIG`（"父进程死亡信号"）。好处是 Node 超时杀掉 `bwrap` 后，**不会有孤儿进程在后台继续跑**。

**② `--new-session`：换工位，切断原来的对讲**

让沙箱进程 `setsid()`（**另起一个会话**），脱离原来的控制终端。

为什么需要？有个冷门攻击叫 **TIOCSTI**：进程可以往自己的终端"伪造键盘输入"，如果它和你的终端还连着，就能**替你在终端里敲命令**。切断会话连接就没这个机会了。

**③ `--cap-drop ALL`：把钥匙串全扔了**

> **capability（能力）** = Linux 把 root 的"超级权力"拆成几十把**钥匙**：改网络配置一把、挂载文件系统一把、改文件属主一把……`root` 就是"钥匙全都有的人"。

`--cap-drop ALL` = **把整串钥匙扔掉**。

最精妙的地方是**顺序**：

```text
内核先借给他一串钥匙（在新 user ns 里有效）→ 用它做完所有挂载 → 扔掉全部钥匙 → 才启动 bash
```

所以沙箱里的 bash 是"**零钥匙的身份，但已经站在装修好的房间里**"。房间是既成事实，不需要钥匙去维持。

#### 第 6 道：命令与 `--`

```ts
argv.push('--chdir', guest, '--', '/bin/bash', '-c', opts.command);
```

`--chdir /workspace` 是"进去就站在这个目录"；`--` 是**清单和正文的分界线**。

`--` 为什么必要？如果命令本身带 `-` 开头的参数（如 `grep --color=never`），没有 `--` 的话 bwrap 会误以为那是**给自己的选项**。

最后 `/bin/bash` 用的是**沙箱里那份只读 bash**，而不是宿主上可能被替换过的 shell。

### 4.6 `wrapWithLimits()` —— 三个保险丝

```ts
const mem = opts.memoryLimitBytes ?? SANDBOX_DEFAULTS.memoryLimitBytes;
if (mem > 0) limits.push(`--as=${mem}`);
const procs = opts.maxProcesses ?? SANDBOX_DEFAULTS.maxProcesses;
if (procs > 0) limits.push(`--nproc=${procs}`);
limits.push(`--cpu=${Math.max(1, Math.ceil(timeoutMs / 1000))}`);
return { file: 'prlimit', args: [...limits, '--', file, ...args] };
```

**大白话**：`bwrap` 只管"隔开"，**不管"用多少电"**。所以用 `prlimit` 在启动前装三个保险丝。

> **rlimit** = 内核给进程设的"配额上限"，超了就报错或被杀。`prlimit` 是设置配额的命令行工具。

| 保险丝 | 通俗解释 | 坑 |
|--------|---------|-----|
| `--as`（`RLIMIT_AS`） | 限制**能圈多少地**（虚拟地址空间） | ⚠️ 圈地 ≠ 真盖房。Java/Go 会先圈一大片备用，实际住的人很少——**地圈不够就起不来**。只能"防失控"，精确计量靠 cgroup |
| `--nproc`（`RLIMIT_NPROC`） | 限制**能生多少孩子**（进程数），防 fork 炸弹 | ⚠️ 内核按**真实用户**全局数孩子，沙箱里的身份就是服务账户——**设太小会把 miniclaw 自己憋死** |
| `--cpu`（`RLIMIT_CPU`） | 限制**累计用多少 CPU 秒**，用完先警告再强杀 | 与 wall-clock 超时互补：就算 Node 事件循环卡住没触发定时器，内核照样到点砍人 |

**容易漏掉的细节**：`prlimit … -- bwrap …` 中，`prlimit` 设好配额后会 **`exec` 替换自己**，不产生额外进程。所以 `bwrap` 的父进程**仍然是 Node**，`--die-with-parent` 那根绳子没被剪断。

> **fork 炸弹** = 一个程序不停"生自己"，几秒钟耗尽系统所有进程名额，整机卡死。

### 4.7 `toResult()` —— 把抱怨翻译成人话

```ts
const timedOut = error.killed === true && error.signal === 'SIGKILL';
const truncated = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
return {
  exitCode: typeof error.code === 'number' ? error.code : timedOut ? 124 : 1,
  …
```

**大白话**：`execFile` 出错时扔过来的是 Node 的异常对象，**模型看不懂**。这里翻成三个明确字段：`timedOut`（是否超时）、`truncated`（是否被截断）、`exitCode`（退出码）。

`execFile` 只有三种"抱怨"方式：

| 情况 | Node 怎么表达 | 这里怎么认 |
|------|--------------|-----------|
| 命令自己失败了 | `error.code` 是数字（退出码） | 直接透传 |
| 超时被杀 | `error.killed === true` | 再确认 `signal === 'SIGKILL'`，避免把"命令自己收到 SIGKILL"误判为超时 |
| 输出太多 | `error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'` | 标记 `truncated` |

超时统一映射成 **124**，只是沿用 GNU `timeout` 命令的老习惯——好处是日志与监控能按退出码直接聚合统计。

---

## 5. 三个最巧妙的机制

### 5.1 user namespace 是"能挂载"的门票

这是整个方案**不需要 root** 的根本原因，也最容易被误解。

普通用户想 `mount` 需要 `CAP_SYS_ADMIN`，而普通用户没有。那 bwrap 凭什么能挂载？

答案：`CLONE_NEWUSER` 创建 user namespace 时，**内核会赋予该进程在这个新 ns 内的完整 capability 集合**。于是：

- 在**新 user ns 内**：bwrap 拥有 `CAP_SYS_ADMIN`，可以 `mount`
- 在**宿主 ns 看**：它仍然只是那个普通账户，什么都没多

这也解释了为什么 Ubuntu 一旦限制非特权 user namespace（`kernel.apparmor_restrict_unprivileged_userns=1` 或 `unprivileged_userns_clone=0`），bwrap **整个就废了**——不是功能少了点，而是门票没了。

### 5.2 先借权限挂载，再丢权限执行

```text
借来的 CAP_SYS_ADMIN ──→ 完成所有 mount ──→ capset(ALL, 0) 丢弃 ──→ exec bash
    （只在 ns 内有效）                                    （零特权）
```

结果是：沙箱里的 bash 以 uid 与你相同、capability 为 0 的身份运行，**却已经身处一个只读系统 + 单写目录 + 断网的挂载视图里**。挂载是既成事实，不需要权限去维持。

这个顺序不能颠倒，否则连挂载都做不了。

### 5.3 uid 映射决定"产物归属正常"

第 3 步的 `uid_map` 是个单映射：宿主 uid ↔ ns 内同一个 uid。所以：

- 沙箱内 `whoami` 显示的就是服务账户，**不是 root**
- 在 `/workspace` 里创建的文件，宿主上属主也是服务账户 → 不会留下 `root:root` 的脏文件导致后续任务写不进去

---

## 6. 三个数据通道

隔离不是"全封闭"，有三个受控通道，理解它们就理解了权限边界：

| 通道 | 方向 | 机制 | 控制手段 |
|------|------|------|---------|
| **工作目录** | 双向 | `--bind hostWorkspace /workspace` | 唯一可写路径；按 conversation 隔离；`--ro-bind` 只能读 |
| **标准输出** | 单向出 | 匿名管道 + `maxBuffer` | 超限杀进程（防输出洪泛 OOM） |
| **环境变量** | 单向入 | `execFile` 的 `env`（**替换**语义） | 白名单 → `LLM_API_KEY` 不存在于沙箱内 |

环境变量这条最值得强调：因为 `env` 是替换而非合并，沙箱内的 `env` 输出里**物理上不存在**任何密钥。即使提示注入让模型执行 `env | curl …`，也无密可传——而且 `curl` 还用不了（断网）。

---

## 7. 能力边界：能防什么、不能防什么

理解"不能防"比"能防"更重要，否则会产生虚假安全感。

| 威胁 | 是否防住 | 依赖的内核机制 |
|------|---------|---------------|
| 读宿主任意文件（`/etc/passwd`、`~/.ssh`、`.env`） | ✅ | mount ns 白名单挂载 |
| 篡改系统文件 | ✅ | `MS_RDONLY` remount |
| setuid 二进制提权 | ✅ | bind 默认带 `MS_NOSUID\|MS_NODEV` |
| 外传数据 / SSRF / 挖矿外连 | ✅ | `CLONE_NEWNET` |
| 杀宿主进程、`ps` 窥探 | ✅ | `CLONE_NEWPID` |
| fork 炸弹 | ✅ | `RLIMIT_NPROC` / cgroup `TasksMax` |
| 内存耗尽拖垮整机 | ⚠️ 部分 | `RLIMIT_AS` 只是粗粒度；真正兜底是 cgroup `MemoryMax` |
| **内核提权漏洞逃逸** | ❌ **不能** | 共享同一内核，没有虚拟化边界 |
| **恶意系统调用面** | ❌ **不能** | 未启用 `--seccomp`，syscall 全开 |
| **提示注入的"语义"操纵** | ❌ **不能** | 沙箱限制"能做什么"，限制不了"模型想做什么" |

最后三行是方案的**已知上限**，对应设计文档 12.3 节"明确不解决的问题"：

- **不是虚拟化**：namespace 隔离共享内核，若内核有 overlayfs/userns 类提权 CVE，理论上可逃逸。要更强需 Firecracker / gVisor。
- **没开 seccomp**：bwrap 支持 `--seccomp FD` 传入 BPF 过滤系统调用，能把 syscall 面从约 400 个砍到几十个。目前未做，是明确的加固缺口。
- **`RLIMIT_AS` ≠ RSS**：`--as` 限制虚拟地址空间，JVM/Go 这类预留大量虚拟地址的程序可能"RSS 很小却起不来"。精确计量必须靠 cgroup。

---

## 8. `persistent` 模式怎么读

`command` 模式每条命令都在全新命名空间里执行，所以**进程与环境状态不会保留**：`cd` 失效、`export` 失效、`npm run dev &` 起的服务立刻被回收。`persistent` 模式补的正是这一块。

一句话概括：**`command` 模式是"每次开一间房"，`persistent` 模式是"开一间房、留一个服务员"。**

把代码读成"**订一间长期包厢**"就通了：

| 步骤 | 代码 | 大白话 |
|------|------|--------|
| **开门** | `open()` | 用和 `command` 模式一模一样的装修标准开一间房，但房里不放"一条命令"，而放一个**服务员**（`SCRIPT`）。服务员进去后就站着等，不退出。 |
| **点名** | `send('true')` | 开门后先喊"在吗"。听到应答（标记回来）才确认服务员到岗——比蒙眼等几秒靠谱。 |
| **点菜** | `send(cmd)` | 命令写成一行，从 `stdin` 递进去。服务员 `read` 到一行就 `eval` 执行。 |
| **上菜** | `onData()` | 服务员把输出和"这道菜做完了，退出码 0"一起喊出来。宿主侧听到标记，就把标记之前那段输出剪下来，交给这条命令。 |
| **收桌** | `buffer` 切片 | 剪走的部分立刻删掉，免得下一道菜串味。 |
| **关门** | `close()` | 直接 `SIGKILL`。房里所有进程靠 `--die-with-parent` 一起被内核收走。 |

**为什么"服务员不退出"如此关键？**

> 因为**命名空间是绑在进程上的**。进程一退出，内核立刻销毁它所在的 PID / 网络 / 挂载视图。`command` 模式每条命令新起进程、执行完就死，视图跟着消失，`cd` 和 `export` 全没了。`persistent` 模式让 shell 一直活着，视图就一直活着——`cd`、环境变量、后台服务自然都还在。

实现细节与限制清单见设计文档 9.6 节。三个关键限制：

1. **多行命令不可用**：`send()` 会把 `\n` 压成空格，因为对端"按行读"。
2. **超时后会话作废**：放弃等待不等于命令停止，迟到输出会污染下一条 → 用 `dirty` 标记，须 `close()` 重建。
3. **隔离强度与 `command` 模式相同**：两者共用 `buildArgv()`，差别只在"状态是否保留"，不在"边界宽窄"。但污染会累积。

---

## 9. 三个"代码里看不出来"的顺序

这三条是理解 bwrap 的关键，但**光读代码看不出来**，因为顺序藏在 bwrap 内部：

| 顺序 | 为什么 |
|------|--------|
| `--dir` 必须在 `--bind` 前 | 先建位置，再接东西。这是**清单内部**的顺序，代码里能看出来 |
| **挂载必须在 `cap-drop` 之前** | 先借钥匙装修，再扔钥匙入住。这是 **bwrap 内部固定顺序**，清单怎么写都不影响 |
| **`--unshare-*` 写在哪儿都行** | 这些是"开关"，bwrap 一开始就全部收集统一处理，不像挂载要按顺序执行 |

第二条最值得记住，因为它就是"**不需要 root 也能建沙箱**"的全部秘密：`user namespace` 让你在**小世界里当临时管理员**（可以挂载），但**出了小世界还是普通员工**（宿主上看什么权力都没多）——而挂载在小世界里已经完成，谁也不需要事后还钥匙。

---

## 10. 术语小抄

| 术语 | 一句话通俗解释 |
|------|--------------|
| namespace | 给进程戴 VR 眼镜，看到的是定制世界，人还在同一台机器 |
| bind mount | 两个房间之间开扇门，同一份东西两边都能碰 |
| capability | root 的超级权力拆成的几十把钥匙 |
| rlimit | 内核给进程设的配额上限（地皮 / 孩子数 / 用电量） |
| signal | 内核发的"通知单"，SIGKILL 是唯一不能拒收的 |
| fork | 进程"生孩子"（复制出一个新进程） |
| execve | 内核"启动程序"的接口，把当前进程变成一个程序的实例 |
| PID | 进程的身份证号 |
| tmpfs | 完全放在内存里的文件系统，断电即消失 |
| procfs | 内核用文件夹形式摆出的系统状态，`/proc/1234` = 1234 号进程 |
| setuid | 带特权的程序，谁运行都临时获得其主人（可能是 root）的权限 |
| seccomp | 系统调用白名单，能把进程能用的"内核功能"砍到只剩几十个 |
| SSRF | 诱导服务器去访问内网地址，把服务器当跳板 |
| TIOCSTI | 往自己的终端伪造键盘输入的接口，可用来替人敲命令 |
| 侧信道 | 不走正常通路、用共享资源偷传数据的暗道（共享内存、时序等） |

---

## 11. 延伸阅读

| 文档 | 关联内容 |
|------|---------|
| [`sandbox-design.md`](./sandbox-design.md) | 完整设计文档：方案对比、抽象层、资源限制、部署、威胁模型 |
| [`sandbox-design.md` 第 5 章](./sandbox-design.md) | 沙箱抽象层与后端选择流程 |
| [`sandbox-design.md` 第 6 章](./sandbox-design.md) | bwrap 挂载策略与命令构造 |
| [`sandbox-design.md` 第 7 章](./sandbox-design.md) | 资源限制与 2C2G 内存预算 |
| [`sandbox-design.md` 第 9 章](./sandbox-design.md) | 全部实现代码（本导读逐段对照的源头） |
| [`sandbox-design.md` 12.3](./sandbox-design.md) | 明确不解决的问题（与本文第 7 节呼应） |
| [`architecture-design.md`](./architecture-design.md) | miniclaw 整体架构 |
