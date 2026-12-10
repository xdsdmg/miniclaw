# persistent 沙箱输出分帧协议改造方案（路线 B）

**版本：** 1.0
**状态：** Draft（待评审，未实现）
**关联问题：** CR 问题 #4 —— `END_MARK` 固定明文，命令输出含 `__MCL_END__` 时会误分帧
**关联文件：** `src/sandbox/bubblewrap.ts`（`BubblewrapPersistentSandbox`）

---

## 1. 背景与目标

### 1.1 现状

`BubblewrapPersistentSandbox` 用一个常驻 shell 脚本循环「读一行 → eval → 打印固定标记」，宿主侧靠 `__MCL_END__:<exit>` 把连续字节流切成一帧一帧。

```sh
# 当前 SCRIPT
while IFS= read -r __mcl_cmd; do
  eval "$__mcl_cmd" 2>&1
  printf '\n__MCL_END__:%d\n' "$?"
done
```

```ts
// 当前 onData
const idx = this.buffer.indexOf(END_MARK);          // 任意位置搜索
const exitCode = Number(marker.split(':').pop() ?? 1); // 宽松解析
const output = this.buffer.slice(0, idx).replace(/\n$/, '');
```

### 1.2 缺陷

| # | 缺陷 | 后果 |
|---|------|------|
| D1 | 标记 `__MCL_END__` 固定、可预测 | 输出中恰好含该串（`cat` 本源码、`grep __MCL_END__`）即误分帧 |
| D2 | `indexOf` 不锚定行首 | `prefix__MCL_END__:5` 也会命中 |
| D3 | 退出码宽松解析 | `__MCL_END__:abc` 得到 `NaN`，状态机被污染 |
| D4 | `buffer` 为 UTF-8 字符串 | `length` 是字符数非字节数；多字节/二进制被破坏 |

### 1.3 目标

1. 输出内容与帧边界**结构性地无关**（不是靠随机降低概率）。
2. 退出码严格解析，格式不符即判协议错误。
3. `eval` 仍在常驻 shell 内执行，`cd` / `export` 等状态持久化不受影响。
4. 字节精确、二进制安全。
5. 改动尽量收敛在 `bubblewrap.ts`，对外接口（`send()` 返回值、`SandboxResult`）不变。

### 1.4 非目标

- 不改 `command` 模式（一次性 `BubblewrapSandbox.run` 不受影响）。
- 不改 tools 层语义。
- 不引入新的沙箱依赖。

---

## 2. 新协议设计

### 2.1 核心思想

标准 base64 字母表为 `A-Za-z0-9+/=`，**不含 `_`**。因此只要把命令输出 base64 编码后再发，任何包含 `_` 的标记（`__MCL_END__`）都不可能出现在 payload 里——这是可证明的无碰撞，而非概率性。

### 2.2 帧格式

每条命令在宿主 pipe 上产生两行：

```
__MCL_END__:<exitCode>\n
<base64 正文（单行，-w 0）>\n
```

- 第 1 行：帧头，行首锚定，`exitCode` 为 `\d+`。
- 第 2 行：base64 正文，不含 `_`、不含换行。
- 行尾 `\n` 作为终止符。

> 为何把帧头和正文分成两行而非拼一行：帧头独立成行后，宿主「先找到行首标记 → 再读下一行到 `\n`」的解析逻辑最直接，且正文起始位置无歧义。

### 2.3 shell 端 SCRIPT（改造后）

```sh
while IFS= read -r __mcl_cmd; do
  __mcl_out=$(mktemp /tmp/mcl.XXXXXX)
  eval "$__mcl_cmd" >"$__mcl_out" 2>&1      # 重定向不建子 shell，cd/export 仍持久
  __mcl_st=$?
  printf '__MCL_END__:%d\n' "$__mcl_st"
  base64 -w 0 "$__mcl_out"
  printf '\n'
  rm -f "$__mcl_out"
done
```

要点：

- **重定向 `>` 而非管道 `|`**：管道会让 `eval` 跑在子 shell 里，导致 `cd` 不持久；简单重定向不 fork，状态保留。
- **退出码先存 `$?`**：`printf`/`base64`/`rm` 会覆盖 `$?`，必须先落 `__mcl_st`。
- **`base64 -w 0`**：不折行，正文是单行。
- `mktemp` 默认 0600，落在 tmpfs `/tmp`，命令结束即 `rm`。

### 2.4 宿主端状态机（onData 改造后）

缓冲从 `string` 改为 `Buffer`：

```ts
private buffer = Buffer.alloc(0);
private readonly END_MARK = Buffer.from('__MCL_END__:');

private onData = (chunk: Buffer): void => {
  if (this.dirty) return;
  this.buffer = Buffer.concat([this.buffer, chunk]);

  // 防洪泛：等待完整帧期间，缓冲超过上限即判脏（base64 有 4/3 膨胀 + 余量）
  const cap = Math.ceil(this.maxOutputBytes * 4 / 3) + 4096;
  if (this.buffer.length > cap) {
    const resolve = this.pending;
    this.pending = undefined;
    this.dirty = true;
    resolve?.({ output: '', exitCode: 1, truncated: true });
    return;
  }

  // 一次 data 可能含多帧（尤其小输出连续执行时），循环消费
  for (;;) {
    const frame = this.tryParseFrame();
    if (!frame) break;                       // 帧不完整，等下一个 chunk
    const resolve = this.pending;
    this.pending = undefined;
    resolve?.(frame);
  }
};
```

`tryParseFrame()` 伪代码：

```ts
private tryParseFrame(): { output: string; exitCode: number; truncated: boolean } | null {
  // 1. 找行首锚定的帧头
  const idx = this.buffer.indexOf(this.END_MARK);
  if (idx === -1) return null;
  if (idx !== 0 && this.buffer[idx - 1] !== 0x0a) return null; // 非行首，忽略

  // 2. 帧头完整（找到帧头的 \n）
  const headerEnd = this.buffer.indexOf(0x0a, idx);
  if (headerEnd === -1) return null;
  const header = this.buffer.slice(idx, headerEnd).toString('utf8'); // "__MCL_END__:<exit>"

  // 3. 严格解析退出码
  const m = /^__MCL_END__:(\d+)$/.exec(header);
  if (!m) { this.dirty = true; return null; }  // 协议异常，判脏
  const exitCode = Number(m[1]);

  // 4. 正文完整（帧头之后的下一行 \n）
  const bodyStart = headerEnd + 1;
  const bodyEnd = this.buffer.indexOf(0x0a, bodyStart);
  if (bodyEnd === -1) return null;

  // 5. base64 解码，字节精确
  const payload = this.buffer.slice(bodyStart, bodyEnd);
  const raw = Buffer.from(payload.toString('utf8'), 'base64');

  // 6. 消费掉整帧（帧头行 + 正文行）
  this.buffer = this.buffer.slice(bodyEnd + 1);

  // 7. 精确截断（ulimit 只是 tmpfs 兜底，真正的截断在此处做）
  let output = raw.toString('utf8');
  let truncated = false;
  if (raw.length > this.maxOutputBytes) {
    output = raw.slice(0, this.maxOutputBytes).toString('utf8');
    truncated = true;
  }
  return { output, exitCode, truncated };
}
```

### 2.5 `open()` / `close()` 改动

- `open()`：注入输出上限供 shell 端 `ulimit` 使用（见 §3），其余不变。
- `close()`：`this.buffer = Buffer.alloc(0)`（原为 `''`）。
- `send()`：**签名与超时/脏检查逻辑不变**；`command.replace(/\n/g, ' ')` 保留。

---

## 3. 资源上限策略（tmpfs 洪泛）

改造后输出先落 tmpfs 临时文件，再 base64，**不再流式**。若命令疯狂输出（`yes`、`cat /dev/zero`），临时文件可能撑爆 tmpfs/RAM，需要兜底。

分两层：

### 3.1 宿主精确截断（主）

`tryParseFrame()` 第 7 步按 `maxOutputBytes` 精确截断，并置 `truncated=true`。用户可见行为与 command 模式的 `maxBuffer` 语义一致。

### 3.2 shell 端 `ulimit -f`（tmpfs 硬兜底）

在 SCRIPT 开头设置 `ulimit -f`，把临时文件大小硬限制在 `maxOutputBytes` 附近（+ 一定余量），防止临时文件无界增长：

```sh
ulimit -f "$__mcl_blocks"
```

- `__mcl_blocks` 通过**环境变量注入**（`MCL_OUT_LIMIT_BYTES`），避免动态拼 SCRIPT：
  - `open()` 的 `env` 里加 `MCL_OUT_LIMIT_BYTES: String(maxOutputBytes)`。
  - SCRIPT 开头：`__mcl_blocks=$(( (${MCL_OUT_LIMIT_BYTES:-10485760} + 1048576) / 512 + 1 ))`（上限 + 1MB 余量，向上取整到 512B 块）。
- 超过 `ulimit -f` 时，写文件的进程收到 `SIGXFSZ` 被杀（退出码 153），tmpfs 文件停在上限处；宿主的第 7 步仍会精确截断到 `maxOutputBytes`。
- `ulimit -f` 的块大小在不同 shell/平台可能是 512B 或 1024B，**实现时需实测验证**，并相应调整换算。若验证麻烦，可放宽为 `maxOutputBytes * 2` 的固定余量，把精确截断完全交给宿主。

> 备选：若 `ulimit -f` 语义/换算过于脆弱，可退而求其次——只依赖已有的 `--fsize`（prlimit，默认 512MB）+ 30s 超时 + 外层 systemd cgroup 兜底，tmpfs 增长理论上被 `--fsize` 封顶，宿主仍精确截断。风险是 512MB 对 2GB 机器偏大。

---

## 4. 边界情况矩阵

| 场景 | 期望行为 |
|------|----------|
| 输出为空（`true` / `printf ''`） | 帧头 `__MCL_END__:0`，正文空行，`output=''` |
| 输出含 `__MCL_END__` / `_` | 被 base64 编码后不再出现，正常返回原文 |
| 输出含换行 / 多行 | base64 单行化，解码后完整还原 |
| 输出含二进制 / NUL | 帧边界字节精确；`output` 仍按 UTF-8 转 string（与 command 模式一致，API 层面非二进制） |
| 输出 > maxOutputBytes | 宿主截断 + `truncated=true` |
| 输出洪泛（`yes`） | `ulimit -f` 封顶 tmpfs；宿主缓冲超 `cap` 判脏；`truncated=true` |
| 命令超时 | `send()` 的 timer 先触发，`dirty=true`，与现在一致 |
| 一次 data 含多帧 | 循环 `tryParseFrame()` 全部消费 |
| 帧被 chunk 截断（半行/半个 base64） | `tryParseFrame()` 返回 null，等下一 chunk |
| 协议异常（帧头非数字退出码） | `dirty=true`，拒绝继续（防御性，正常不会发生） |
| 握手 `send('true')` | 帧头 `__MCL_END__:0` + 空正文，握手通过 |

---

## 5. 依赖与兼容性

| 依赖 | 说明 |
|------|------|
| `mktemp` | coreutils，`/usr/bin` 已 ro-bind 进沙箱 |
| `base64 -w 0` | GNU coreutils；Ubuntu 24.04 可用。macOS/BSD `base64` 无 `-w`，但 persistent 模式当前仅 bwrap(Linux) 支持，无影响 |
| `ulimit -f` | bash builtin，无额外依赖 |

对外不变：

- `BubblewrapPersistentSandbox.send()` 返回 `{ output, exitCode, truncated }` 不变。
- `tools.ts` 的 `runInSandbox()` 无需改动。
- `SandboxResult` / `ToolExecutor` 无需改动。

---

## 6. 测试方案

### 6.1 单元测试（宿主解析器）

把 `tryParseFrame` 的帧解析逻辑抽成**纯函数**（输入 Buffer、输出 frame 或 null），便于脱离子进程测试：

| 用例 | 预期 |
|------|------|
| 完整一帧 `__MCL_END__:0\n<base64>\n` | 正确解出 exit=0、output |
| 空正文帧 | output='' |
| 半帧（无结尾 `\n`） | 返回 null，不消费 |
| 两个完整帧在一个 Buffer | 依次解出两帧 |
| 正文含 `__MCL_END__` 的 base64 前缀碰撞 | 仍只按真实帧头切分（行首锚定） |
| 帧头非行首（`x__MCL_END__:0`） | 忽略/等待，不误切 |
| 帧头退出码非数字 | 判协议错误 |
| 正文解码后 > maxOutputBytes | 截断 + truncated=true |
| 二进制/NUL 正文 | 解码字节数精确 |

### 6.2 集成测试（需 bwrap）

| 用例 | 预期 |
|------|------|
| `send("echo '__MCL_END__:99'")` | 正常返回原文 `__MCL_END__:99`，exit=0（**回归本次 bug**） |
| `send("printf 'a\\0b' | base64")` 等二进制 | 帧不串、字节数正确 |
| `send("cat 本源码文件")`（含 `__MCL_END__`） | 正常返回 |
| `cd` / `export` 后两次 `send` | 状态持久化不被破坏 |
| `send('yes', 500)` 输出洪泛 | truncated/dirty，沙箱可 `close()` 回收 |
| 多字节中文/emoji 输出 | 字节计数正确，无乱码截断 |

### 6.3 与现有回归

`test/tools/glob.test.ts` 等工具层测试不受影响；`npm run build` 通过。

---

## 7. 实施步骤

1. 抽帧解析为纯函数（如 `parseFrames(buffer, maxOutputBytes)`），先写 §6.1 单测。
2. 改 SCRIPT（`mktemp` + 重定向 + `base64 -w 0` + 帧头/正文分行）。
3. 改 `open()`：`buffer` 初始化、`env` 注入 `MCL_OUT_LIMIT_BYTES`。
4. 改 `onData`/`tryParseFrame`：Buffer 化、行首锚定、严格退出码、循环消费、精确截断。
5. 改 `close()`：Buffer 重置。
6. `npm run build` + 跑 `test/sandbox`（新增）+ §6.2 集成用例。
7. 手工验证 `echo '__MCL_END__:99'` 与 `cat` 含标记文件的场景。

---

## 8. 风险与备选

| 风险 | 缓解 / 备选 |
|------|-------------|
| `ulimit -f` 块大小平台差异 | 实测验证；或放宽为 2x 余量，精确截断交给宿主 |
| tmpfs 洪泛（未加 ulimit 时） | 依赖 `--fsize` + 超时 + cgroup 兜底，宿主仍精确截断 |
| base64 使缓冲峰值变大（10MB→~13.3MB） | 可接受；`cap` 公式已计入 4/3 膨胀 |
| 临时文件与 base64 的额外 CPU 开销 | 单条命令毫秒级，可忽略 |
| 恶意命令读 `/proc/1/cmdline` 伪造标记 | 本方案下伪造无效：正文被 base64 包裹，标记含 `_` 不可能出现在正文；帧头由宿主行首锚定 + 严格解析 |

---

## 9. 结论

路线 B 用「**重定向到 tmpfs 临时文件 + base64 编码正文 + 行首锚定的 `_` 标记 + Buffer 化严格解析**」把分帧正确性从概率问题变成结构性保证，同时修复字节计数与二进制问题。改动集中在 `bubblewrap.ts`，对外接口不变，建议作为问题 #4 的最终方案。
