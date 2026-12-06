/**
 * conversation 级 workspace 作用域管理。
 *
 * 并发安全设计：本类是无状态的。不保存 conversationId / dir 字段，所有操作显式传参。
 * 原因：ToolExecutor 是 server 级共享单例，多个并发任务会交错调用 begin/end；
 * 若把 workspace 存进实例字段，A 的 begin 会被 B 覆盖，A 随后的命令就落到 B 的
 * workspace —— 跨 conversation 串扰。所以 begin() 只返回路径，由调用方挂到
 * per-task 上下文（execContext.scope.workspace），执行命令时再显式传入。
 */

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
