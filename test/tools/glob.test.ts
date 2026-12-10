import { ToolExecutor, ToolExecutionContext } from '../../src/tools.js';
import { Sandbox, SandboxResult } from '../../src/sandbox/types.js';

/**
 * executeGlob 的路径穿越回归测试。
 *
 * 背景：pattern 里允许出现 `..`（`.` 在 ALLOWED 白名单内），而 path.posix.join
 * 不会消掉 `..`，因此 pattern 必须和 searchPath 组合后再次做越界校验。
 */

describe('ToolExecutor.executeGlob 路径穿越防护', () => {
  const workspace = '/tmp/miniclaw-glob-test/conv/workspace';
  const ctx: ToolExecutionContext = { workspace, conversationId: 'conv' };

  function makeExecutor(onCommand: (cmd: string) => SandboxResult): {
    executor: ToolExecutor;
    commands: string[];
  } {
    const commands: string[] = [];
    const sandbox: Sandbox = {
      name: 'mock',
      isAvailable: async () => true,
      run: async (opts) => {
        commands.push(opts.command);
        return onCommand(opts.command);
      },
    };
    const executor = new ToolExecutor(
      async () => sandbox,
      {
        sandboxRoot: '/tmp/miniclaw-glob-test',
        keepWorkspace: true,
        allowNet: false,
        timeoutMs: 1000,
        maxOutputBytes: 1024 * 1024,
        mode: 'command',
      },
    );
    return { executor, commands };
  }

  const ok = (): SandboxResult => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    truncated: false,
    backend: 'mock',
  });

  it('拒绝 pattern 中的 .. 逃逸，且不触达沙箱', async () => {
    const { executor, commands } = makeExecutor(ok);

    await expect(executor.execute('glob', { pattern: '../../*' }, ctx)).rejects.toThrow('路径越界');
    await expect(executor.execute('glob', { pattern: '../..' }, ctx)).rejects.toThrow('路径越界');
    await expect(executor.execute('glob', { pattern: 'src/../../etc/passwd' }, ctx)).rejects.toThrow('路径越界');

    // 越界应在进入沙箱之前就被拦截
    expect(commands).toHaveLength(0);
  });

  it('合法 pattern 正常拼接，且通配符被保留在 workspace 内', async () => {
    const { executor, commands } = makeExecutor(() => ({
      ...ok(),
      stdout: 'src/a.ts\nsrc/b.ts',
    }));

    const out = await executor.execute('glob', { pattern: 'src/**/*.ts' }, ctx);

    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('src/**/*.ts');
    // 通配符不参与目录层级解析，最终仍是 workspace 相对路径，而不是绝对/越界路径
    expect(commands[0]).not.toContain('../../');
    expect(out).toContain('src/a.ts');
  });
});
