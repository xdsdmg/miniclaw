/**
 * 环境变量装配与后端选择，是上层唯一需要感知的入口。
 */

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
export { DirectSandbox } from './direct';
export { BubblewrapSandbox, BubblewrapPersistentSandbox } from './bubblewrap';
