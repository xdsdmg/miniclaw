/**
 * DockerSandbox：Docker 容器后端（可选，P4 阶段实现）。
 *
 * 当前为占位实现：isAvailable() 返回 false，使 auto 模式跳过 docker 落到 bwrap/direct。
 */

import { Sandbox, SandboxResult, SandboxRunOptions } from './types';

export class DockerSandbox implements Sandbox {
  readonly name = 'docker';

  async isAvailable(): Promise<boolean> {
    return false; // P4 待实现
  }

  async run(_opts: SandboxRunOptions): Promise<SandboxResult> {
    throw new Error('DockerSandbox 尚未实现');
  }
}
