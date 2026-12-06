/**
 * 沙箱抽象层类型定义
 *
 * 所有后端（direct / bubblewrap / docker）面向此契约编程，
 * 使 tools.ts 可无缝替换后端。
 */

/**
 * 沙箱后端类型
 *
 * - 'auto'   ：自动选择。按 bwrap → docker → direct 顺序探测。
 * - 'bwrap'  ：Bubblewrap。最小特权容器，Linux 上首选。
 * - 'docker' ：Docker 容器。隔离更强、跨平台，需 daemon 可达。
 * - 'direct' ：直连模式。不隔离，最后兜底，保留黑名单校验。
 */
export type SandboxType = 'auto' | 'bwrap' | 'docker' | 'direct';

/**
 * 执行模式
 *
 * - 'command'    ：一次性命令模式。每次调用新建沙箱 → 执行 → 销毁。
 * - 'persistent' ：持久化模式。同一 conversation 内复用同一沙箱实例，
 *                  保留环境状态（cd、变量、后台进程）。
 */
export type SandboxMode = 'command' | 'persistent';

/**
 * 单次执行请求：描述「要跑什么、以什么资源约束跑」。
 * 除 command 外所有字段均可选，缺省时由 SANDBOX_DEFAULTS 兜底。
 */
export interface SandboxRunOptions {
  /** 必填。要执行的 shell 命令字符串，直接传给沙箱内的 shell。 */
  command: string;
  /**
   * 宿主侧 workspace 的绝对路径。后端将其绑定挂载到沙箱内 guestWorkdir（/workspace），
   * 命令在沙箱内以 /workspace 为工作目录执行。
   */
  hostWorkspace?: string;
  /** 只读挂载列表：把宿主路径 host 以只读方式挂载到沙箱内 guest。 */
  readOnlyMounts?: Array<{ host: string; guest: string }>;
  /** 环境变量白名单（调用方已过滤掉敏感变量）。注入沙箱进程的最小环境。 */
  env?: Record<string, string>;
  /** 命令超时（毫秒），默认 30000。超时强制终止进程，结果 timedOut=true。 */
  timeoutMs?: number;
  /** stdout+stderr 输出截断上限（字节），默认 10MB。超过则 truncated=true。 */
  maxOutputBytes?: number;
  /** 是否允许网络访问，默认 false（断网）。 */
  network?: boolean;
  /** 内存上限（字节），默认 512MB。映射为 prlimit --as / docker --memory。 */
  memoryLimitBytes?: number;
  /** CPU 配额百分比，默认 100（单核满）。映射为 prlimit --cpu / docker --cpus。 */
  cpuQuotaPercent?: number;
  /** 最大进程数，默认 64。映射为 prlimit --nproc / docker --pids-limit。 */
  maxProcesses?: number;
  /**
   * 单文件大小上限（字节），默认 512MB。映射为 prlimit --fsize（RLIMIT_FSIZE），
   * 防单文件写满磁盘。注意它限制的是「单个文件」，不是 workspace 总磁盘配额。
   */
  maxFileBytes?: number;
}

/**
 * 执行结果：描述「命令跑完的结果」。
 */
export interface SandboxResult {
  /** 命令退出码。0 表示成功，非 0 表示失败。 */
  exitCode: number;
  /** 标准输出。工具执行结果返回给 LLM 的主要载体。 */
  stdout: string;
  /** 标准错误输出。用于诊断失败原因。 */
  stderr: string;
  /** 是否因超时被终止。 */
  timedOut: boolean;
  /** 是否因超过 maxOutputBytes 被截断。 */
  truncated: boolean;
  /** 实际执行的后端名（'bwrap' / 'docker' / 'direct'），用于日志与审计。 */
  backend: string;
}

/**
 * 所有后端必须实现的契约。
 */
export interface Sandbox {
  /** 后端标识名，用于回填 result.backend 与日志。 */
  readonly name: string;
  /** 探测当前环境是否可用。 */
  isAvailable(): Promise<boolean>;
  /** 核心方法：执行一次命令并返回结果。 */
  run(opts: SandboxRunOptions): Promise<SandboxResult>;
  /** 可选生命周期清理钩子。persistent 模式用于关闭沙箱。 */
  dispose?(): Promise<void>;
}

/**
 * 全局默认值。as const 使各值成为字面量只读类型。
 */
export const SANDBOX_DEFAULTS = {
  /** 默认超时 30 秒，与旧实现 execAsync 的 timeout: 30000 一致。 */
  timeoutMs: 30_000,
  /** 默认输出上限 10MB。 */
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
   * 沙箱内命令始终在此执行。
   */
  guestWorkdir: '/workspace',
} as const;
