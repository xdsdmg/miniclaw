/**
 * DirectSandbox：直连模式，作为无隔离时的最后兜底。
 *
 * 不创建任何命名空间，直接交宿主 exec 执行。黑名单从 ToolExecutor 迁移到此处，
 * 环境变量采用替换语义（与 BubblewrapSandbox 一致），宿主密钥不会进入子进程。
 */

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
