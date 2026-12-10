/**
 * Bubblewrap 后端：基于 bwrap 的最小特权容器。
 *
 * run() 只做三件事：拼装 argv、套上资源限制（prlimit）、执行并归一化结果。
 * persistent 模式在子类 BubblewrapPersistentSandbox 中实现。
 */

import { execFile, spawn, ChildProcessWithoutNullStreams } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import { Sandbox, SandboxResult, SandboxRunOptions, SANDBOX_DEFAULTS } from './types';

const execFileAsync = promisify(execFile);

/**
 * 只读挂载的系统目录。
 *
 * 为什么不直接 --ro-bind / /？
 *   整根只读挂载会把宿主的一切（/etc/passwd、~/.ssh、.env、其他项目）
 *   暴露给沙箱，等于没隔离。这里只挑"运行命令所必需"的最小集合。
 * 各目录是否存在由运行时判断。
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
  readonly name: string = 'bwrap';

  /**
   * prlimit 可用性缓存（三态）：undefined 未探测 / true 可用 / false 不可用。
   */
  private prlimitAvailable?: boolean;

  async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync('bwrap', ['--version'], { timeout: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  async run(opts: SandboxRunOptions): Promise<SandboxResult> {
    const timeoutMs = opts.timeoutMs ?? SANDBOX_DEFAULTS.timeoutMs;
    const maxOutputBytes = opts.maxOutputBytes ?? SANDBOX_DEFAULTS.maxOutputBytes;

    // 宿主侧的 conversation workspace。
    const hostWorkdir = opts.hostWorkspace ?? process.cwd();
    fs.mkdirSync(hostWorkdir, { recursive: true, mode: 0o700 });

    const argv = this.buildArgv(opts, hostWorkdir);
    const { file, args } = await this.wrapWithLimits('bwrap', argv, opts, timeoutMs);

    try {
      const { stdout, stderr } = await execFileAsync(file, args, {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: maxOutputBytes,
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
   * 拼装 bwrap 参数：挂载 → 隔离 → 加固 → 命令。
   * 子类（persistent 模式）复用此方法，故为 protected。
   */
  protected buildArgv(opts: SandboxRunOptions, hostWorkdir: string): string[] {
    const guest = SANDBOX_DEFAULTS.guestWorkdir;
    const argv: string[] = [];

    // 1. 只读挂载系统目录
    for (const p of SYSTEM_RO_BINDS) {
      if (fs.existsSync(p)) argv.push('--ro-bind', p, p);
    }
    for (const m of opts.readOnlyMounts ?? []) {
      argv.push('--ro-bind', m.host, m.guest);
    }

    // 2. 唯一可写目录：/workspace 绑定宿主 conversation workspace
    argv.push('--dir', guest, '--bind', hostWorkdir, guest);

    // 3. 基础伪文件系统
    argv.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');

    // 4. 命名空间隔离
    argv.push('--unshare-pid', '--unshare-ipc', '--unshare-uts');
    if (!opts.network) argv.push('--unshare-net');

    // 5. 安全加固
    argv.push('--die-with-parent', '--new-session', '--cap-drop', 'ALL');

    // 6. 工作目录与命令
    argv.push('--chdir', guest, '--', '/bin/bash', '-c', opts.command);

    return argv;
  }

  /**
   * bwrap 只做 namespace 隔离，不做资源限制。
   * 因此在 exec bwrap 之前先用 prlimit 给自身设好 rlimit。
   */
  protected async wrapWithLimits(
    file: string,
    args: string[],
    opts: SandboxRunOptions,
    timeoutMs: number,
  ): Promise<{ file: string; args: string[] }> {
    if (!(await this.hasPrlimit())) return { file, args };

    const limits: string[] = [];

    // RLIMIT_AS：虚拟地址空间上限
    const mem = opts.memoryLimitBytes ?? SANDBOX_DEFAULTS.memoryLimitBytes;
    if (mem > 0) limits.push(`--as=${mem}`);

    // RLIMIT_NPROC：进程/线程数上限，防 fork 炸弹
    const procs = opts.maxProcesses ?? SANDBOX_DEFAULTS.maxProcesses;
    if (procs > 0) limits.push(`--nproc=${procs}`);

    // RLIMIT_CPU：累计 CPU 时间上限
    limits.push(`--cpu=${Math.max(1, Math.ceil(timeoutMs / 1000))}`);

    // RLIMIT_FSIZE：单文件大小上限，防单文件写满磁盘
    const maxFile = opts.maxFileBytes ?? SANDBOX_DEFAULTS.maxFileBytes;
    if (maxFile > 0) limits.push(`--fsize=${maxFile}`);

    return { file: 'prlimit', args: [...limits, '--', file, ...args] };
  }

  /** 探测并缓存 prlimit 是否可用。 */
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

  /** 把 execFile 抛出的异常归一化为 SandboxResult。 */
  private toResult(error: any): SandboxResult {
    const timedOut = error.killed === true && error.signal === 'SIGKILL';
    const truncated = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    return {
      exitCode: typeof error.code === 'number' ? error.code : timedOut ? 124 : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      timedOut,
      truncated,
      backend: this.name,
    };
  }
}

/**
 * 输出分帧标记。
 *
 * 帧格式（见 docs/persistent-framing-fix-plan.md）：
 *   第 1 行：`__MCL_END__:<退出码>\n`
 *   第 2 行：`<base64 正文>\n`
 * base64 字母表（A-Za-z0-9+/=）不含 `_`，因此正文中不可能出现本标记，
 * 从结构上杜绝了「命令输出恰好含标记导致误分帧」。
 */
const END_MARK = Buffer.from('__MCL_END__:');

/** 从 buffer 头部解析一帧的返回结果。 */
export type FrameParseResult =
  | { ok: false; reason: 'incomplete' | 'protocol-error' }
  | { ok: true; frame: { output: string; exitCode: number; truncated: boolean }; consumed: number };

/**
 * 从 buffer 头部解析一帧（纯函数，无副作用，便于单测）。
 *
 * - `ok:false, reason:'incomplete'`：数据不完整，需等更多字节；
 * - `ok:false, reason:'protocol-error'`：帧头格式异常（调用方应判脏）；
 * - `ok:true`：成功切出一帧，`consumed` 为已消费字节数。
 */
export function parsePersistentFrame(buffer: Buffer, maxOutputBytes: number): FrameParseResult {
  // 1. 找行首锚定的帧头
  const idx = buffer.indexOf(END_MARK);
  if (idx === -1) return { ok: false, reason: 'incomplete' };
  if (idx !== 0 && buffer[idx - 1] !== 0x0a) return { ok: false, reason: 'incomplete' }; // 非行首

  // 2. 帧头完整（找到帧头的 \n）
  const headerEnd = buffer.indexOf(0x0a, idx);
  if (headerEnd === -1) return { ok: false, reason: 'incomplete' };
  const header = buffer.slice(idx, headerEnd).toString('utf8'); // "__MCL_END__:<exit>"

  // 3. 严格解析退出码
  const m = /^__MCL_END__:(\d+)$/.exec(header);
  if (!m) return { ok: false, reason: 'protocol-error' };
  const exitCode = Number(m[1]);

  // 4. 正文完整（帧头之后的下一行 \n）
  const bodyStart = headerEnd + 1;
  const bodyEnd = buffer.indexOf(0x0a, bodyStart);
  if (bodyEnd === -1) return { ok: false, reason: 'incomplete' };

  // 5. base64 解码，字节精确
  const payload = buffer.slice(bodyStart, bodyEnd);
  const raw = Buffer.from(payload.toString('utf8'), 'base64');

  // 6. 精确截断（ulimit 只是 tmpfs 兜底，真正的截断在此处做）
  let output = raw.toString('utf8');
  let truncated = false;
  if (raw.length > maxOutputBytes) {
    output = raw.slice(0, maxOutputBytes).toString('utf8');
    truncated = true;
  }

  return { ok: true, frame: { output, exitCode, truncated }, consumed: bodyEnd + 1 };
}

export class BubblewrapPersistentSandbox extends BubblewrapSandbox {
  readonly name = 'bwrap-persistent';

  /** bwrap 进程句柄；undefined 表示尚未 open() 或已 close() */
  private child?: ChildProcessWithoutNullStreams;

  /**
   * 尚未消费的原始输出（字节级缓冲）。
   *
   * 管道是流式的：一次 data 事件可能只送来半行、半个 base64 正文，
   * 必须先攒在缓冲里，等到能切出一整帧（帧头行 + 正文行）时再出结果。
   */
  private buffer = Buffer.alloc(0);

  /**
   * 单条命令输出上限（字节）。与 command 模式的 maxBuffer 语义一致：
   * 缓冲超过该值仍等不到完整标记行，说明输出失控，截断并判脏。
   */
  private maxOutputBytes = SANDBOX_DEFAULTS.maxOutputBytes;

  /**
   * 当前等待结果的那条命令的回调。
   * 同一时刻最多挂一个 —— 命令是串行执行的，这也顺便构成了并发保护。
   */
  private pending?: (r: { output: string; exitCode: number; truncated: boolean }) => void;

  /**
   * 会话是否已经"脏"了。触发场景：某条命令超时或输出洪泛。
   * 此时只是放弃了等待，沙箱里那条命令其实还在跑；迟到输出会污染下一条。
   */
  private dirty = false;

  /**
   * 沙箱内常驻的 shell 脚本。
   *
   * 循环「读一行 → 执行 → 输出一帧」。关键点：
   *   - 命令输出重定向到 tmpfs 临时文件（`>` 不建子 shell，cd/export 仍持久）；
   *   - 帧头 + base64 正文分两行输出，正文被 base64 包裹后不可能含 `_`，
   *     因此 `__MCL_END__` 标记不会与正文冲突；
   *   - `ulimit -f`（1024 字节块）封顶临时文件，防止 tmpfs 洪泛，精确截断在宿主侧。
   * while 循环让 shell 进程不退出，于是它所在的命名空间在整个 conversation 期间持续存活。
   */
  static readonly SCRIPT =
    '__mcl_blocks=$(( (${MCL_OUT_LIMIT_BYTES:-10485760} + 1048576 + 1023) / 1024 ))\n' +
    'ulimit -f "$__mcl_blocks"\n' +
    'while IFS= read -r __mcl_cmd; do\n' +
    '  __mcl_out=$(mktemp /tmp/mcl.XXXXXX)\n' +
    '  eval "$__mcl_cmd" >"$__mcl_out" 2>&1\n' +
    '  __mcl_st=$?\n' +
    '  printf \'__MCL_END__:%d\\n\' "$__mcl_st"\n' +
    '  base64 -w 0 "$__mcl_out"\n' +
    '  printf \'\\n\'\n' +
    '  rm -f "$__mcl_out"\n' +
    'done\n';

  /**
   * 开门：启动常驻沙箱。
   * 与 command 模式的差别只有一处：argv 末尾的「命令」从用户命令换成了 SCRIPT。
   */
  async open(opts: Omit<SandboxRunOptions, 'command'>): Promise<void> {
    const hostWorkdir = opts.hostWorkspace ?? process.cwd();
    fs.mkdirSync(hostWorkdir, { recursive: true, mode: 0o700 });

    this.maxOutputBytes = opts.maxOutputBytes ?? SANDBOX_DEFAULTS.maxOutputBytes;

    const fullOpts: SandboxRunOptions = {
      ...opts,
      command: BubblewrapPersistentSandbox.SCRIPT,
    };
    const argv = this.buildArgv(fullOpts, hostWorkdir);

    const { file, args } = await this.wrapWithLimits(
      'bwrap',
      argv,
      fullOpts,
      opts.timeoutMs ?? SANDBOX_DEFAULTS.timeoutMs,
    );

    this.child = spawn(file, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: opts.env?.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        ...opts.env,
        // 注入输出上限，供 SCRIPT 里的 ulimit -f 计算块数使用
        MCL_OUT_LIMIT_BYTES: String(this.maxOutputBytes),
      },
    });

    this.child.stdout.on('data', this.onData);
    this.child.stderr.on('data', this.onData);

    // 握手探活：投一条 true，等它的分帧标记回来。
    await this.send('true', 5_000);
  }

  /**
   * 输出解析器：把字节流按帧（帧头行 + base64 正文行）切成「一条命令一份输出」。
   */
  private onData = (chunk: Buffer): void => {
    if (this.dirty) return;                    // 已判死，丢弃迟到输出

    this.buffer = Buffer.concat([this.buffer, chunk]);

    // 输出洪泛保护：等待完整帧期间，缓冲超过上限（base64 约 4/3 膨胀 + 余量）即判脏。
    const cap = Math.ceil(this.maxOutputBytes * 4 / 3) + 4096;
    if (this.buffer.length > cap) {
      const resolve = this.pending;
      this.pending = undefined;
      this.dirty = true;
      resolve?.({ output: '', exitCode: 1, truncated: true });
      return;
    }

    // 一次 data 事件可能带来多帧（小输出连续执行时），循环消费。
    for (;;) {
      const frame = this.tryParseFrame();
      if (!frame) break;                       // 帧不完整，等下一个 chunk
      const resolve = this.pending;
      this.pending = undefined;
      resolve?.(frame);
    }
  };

  /**
   * 从缓冲头部切出一帧。返回 null 表示数据尚不足以构成完整帧。
   */
  private tryParseFrame(): { output: string; exitCode: number; truncated: boolean } | null {
    const r = parsePersistentFrame(this.buffer, this.maxOutputBytes);
    if (!r.ok) {
      if (r.reason === 'protocol-error') this.dirty = true;
      return null;
    }
    this.buffer = this.buffer.slice(r.consumed);
    return r.frame;
  }

  /**
   * 投递一条命令并等待结果。串行模型：同一时刻只允许一条命令在飞。
   */
  async send(
    command: string,
    timeoutMs: number = SANDBOX_DEFAULTS.timeoutMs,
  ): Promise<{ output: string; exitCode: number; truncated: boolean }> {
    if (!this.child) throw new Error('persistent sandbox not started, call open() first');
    if (this.dirty) throw new Error('persistent sandbox is dirty (previous command timed out), close() and rebuild');
    if (this.pending) throw new Error('previous command has not returned yet; persistent mode does not support concurrency');

    return new Promise<{ output: string; exitCode: number; truncated: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        this.dirty = true;
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${command}`));
      }, timeoutMs);

      this.pending = (r) => {
        clearTimeout(timer);
        resolve(r);
      };

      // 把命令压成单行写入：沙箱内脚本按行读取，命令里不能出现换行。
      this.child!.stdin.write(command.replace(/\n/g, ' ') + '\n');
    });
  }

  /**
   * 关门：终止常驻沙箱。
   */
  async close(): Promise<void> {
    if (!this.child) return;
    this.child.kill('SIGKILL');
    this.child = undefined;
    this.buffer = Buffer.alloc(0);
    this.pending = undefined;
    this.dirty = false;
  }
}
