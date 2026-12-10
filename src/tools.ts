/**
 * Tool Executor
 *
 * Executes external tools called by the Agent, currently supports:
 *   - File operations: file_read, file_write, file_edit
 *   - Search:         glob, grep
 *   - Execution:      bash, python
 *   - Web:            web_search, web_fetch
 *
 * 沙箱接入（见 docs/sandbox-design.md）：
 *   - bash / python / file_* / glob / grep 全部经沙箱执行；
 *   - workspace 与 persistent 沙箱按 per-task 作用域（ToolExecutionContext）隔离，
 *     不落库到共享单例，避免并发任务跨 conversation 串扰。
 */

import * as fs from 'fs';
import * as path from 'path';
import * as dns from 'dns';
import { Sandbox, SandboxResult, SandboxMode, SANDBOX_DEFAULTS } from './sandbox/types';
import { SandboxScope } from './sandbox/scope';
import { BubblewrapPersistentSandbox } from './sandbox/bubblewrap';

/** 沙箱延迟解析：Agent 构造函数是同步的，isAvailable() 是异步的 */
export type SandboxProvider = () => Promise<Sandbox>;

export interface ToolExecutorOptions {
  sandboxRoot: string;
  keepWorkspace: boolean;
  allowNet: boolean;
  timeoutMs: number;
  maxOutputBytes: number;
  /** 执行模式：command（每命令新进程）/ persistent（每 conversation 常驻沙箱） */
  mode: SandboxMode;
}

/**
 * 工具执行的 per-task 作用域上下文：由 beginScope 建立、runLoop 每次 execute()
 * 透传、endScope 回收。persistent 沙箱作为「资源型状态」也一并挂在这里。
 */
export interface ToolExecutionContext {
  /** 当前 conversation 的 workspace 宿主侧绝对路径 */
  workspace: string;
  /** 用于 endScope 定位要清理的目录 */
  conversationId: string;
  /** persistent 模式下的常驻沙箱句柄；command 模式为 undefined */
  persistent?: BubblewrapPersistentSandbox;
}

/** 环境变量白名单：过滤敏感变量，提供最小运行环境 */
export function buildSafeEnv(): Record<string, string> {
  const ALLOW = ['PATH', 'LANG', 'LC_ALL', 'HOME', 'TERM', 'TZ'];
  const DENY = /(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE)/i;
  const env: Record<string, string> = { PATH: '/usr/local/bin:/usr/bin:/bin' };
  for (const key of ALLOW) {
    const v = process.env[key];
    if (v && !DENY.test(key)) env[key] = v;
  }
  return env;
}

/** 判断 IP 是否为内网/环回/链路本地/云元数据地址 */
export function isPrivateIp(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length === 4) {
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
    if (a === 0 || a === 10 || a === 127) return true;          // 0/8、10/8、127/8
    if (a === 169 && b === 254) return true;                     // 169.254/16 链路本地+元数据
    if (a === 172 && b >= 16 && b <= 31) return true;            // 172.16/12
    if (a === 192 && b === 168) return true;                     // 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return true;           // 100.64/10 CGNAT
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;            // 环回/未指定
  if (lower.startsWith('fe8') || lower.startsWith('fe9') ||
      lower.startsWith('fea') || lower.startsWith('feb')) return true; // fe80::/10 链路本地
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;    // fc00::/7 ULA
  return false;
}

/**
 * SSRF 校验：仅允许 http/https，且解析后的 IP 不得是内网/环回/链路本地/云元数据。
 * 已知残余：重定向的每一跳未重新做 IP 校验，DNS rebinding 也无法彻底防——
 * 彻底解决需逐跳代理或在 socket 层固定解析后的 IP。
 */
export async function validateWebUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme: ${url.protocol}`);
  }
  const host = url.hostname;
  if (!host) throw new Error(`URL 缺少主机名: ${raw}`);

  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new Error(`DNS 解析失败: ${host}`);
  }
  for (const r of addrs) {
    if (isPrivateIp(r.address)) {
      throw new Error(`禁止访问内网/元数据地址: ${host} (${r.address})`);
    }
  }
  return url;
}

/**
 * Tool Executor Class
 * Unified management of all available tool executions
 */
export class ToolExecutor {
  /** command 模式的后端（run() 无实例状态，可跨任务共享） */
  private sandbox?: Sandbox;
  private readonly scope: SandboxScope;

  constructor(
    private readonly sandboxProvider: SandboxProvider,
    private readonly options: ToolExecutorOptions,
  ) {
    this.scope = new SandboxScope({
      root: options.sandboxRoot,
      keepWorkspace: options.keepWorkspace,
    });
  }

  /**
   * 任务开始时由 Agent 调用，建立 per-task 作用域并返回上下文。
   * 总是建立 workspace；persistent 模式额外 open 一个常驻沙箱。
   * 只返回、不保存 —— 避免并发任务在共享单例上互相覆盖。
   */
  async beginScope(conversationId: string): Promise<ToolExecutionContext> {
    const workspace = this.scope.begin(conversationId);
    const ctx: ToolExecutionContext = { workspace, conversationId };

    if (this.options.mode === 'persistent') {
      const persistent = new BubblewrapPersistentSandbox();
      await persistent.open({
        hostWorkspace: workspace,
        network: this.options.allowNet,
        env: buildSafeEnv(),
      });
      ctx.persistent = persistent;
    }
    return ctx;
  }

  /** 任务结束时由 Agent 调用：关常驻沙箱（若有）+ 清理 workspace */
  async endScope(ctx: ToolExecutionContext): Promise<void> {
    await ctx.persistent?.close();
    this.scope.end(ctx.conversationId);
  }

  private async sandboxInstance(): Promise<Sandbox> {
    if (!this.sandbox) {
      this.sandbox = await this.sandboxProvider();
    }
    return this.sandbox;
  }

  /**
   * 统一执行入口：persistent 走常驻沙箱的 send()，command 走 sandbox.run()，
   * 两者都归一化为 SandboxResult 交给 formatResult。
   */
  private async runInSandbox(
    ctx: ToolExecutionContext,
    command: string,
    network?: boolean,
  ): Promise<SandboxResult> {
    const allowNet = network ?? this.options.allowNet;

    // persistent 沙箱的网络在 open() 时固定；单条命令若需要不同的网络策略
    // （如 web_fetch 请求开网，而会话默认断网），则退回 command 模式执行。
    if (ctx.persistent && allowNet === this.options.allowNet) {
      const { output, exitCode, truncated } = await ctx.persistent.send(command, this.options.timeoutMs);
      return {
        exitCode,
        stdout: output,
        stderr: '',
        timedOut: false,
        truncated,
        backend: ctx.persistent.name,
      };
    }

    const sandbox = await this.sandboxInstance();
    return sandbox.run({
      command,
      hostWorkspace: ctx.workspace,
      network: allowNet,
      timeoutMs: this.options.timeoutMs,
      maxOutputBytes: this.options.maxOutputBytes,
      env: buildSafeEnv(),
    });
  }

  // ── 路径翻译与 shell 转义 ────────────────────────────────────────

  /** 校验并返回 workspace 相对 posix 路径（如 'src/a.ts'）；越界抛错 */
  private toRel(ctx: ToolExecutionContext, p: string): string {
    const host = this.scope.resolveInside(ctx.workspace, p); // 越界即抛
    const rel = path.relative(ctx.workspace, host) || '.';
    return rel.split(path.sep).join('/');
  }

  /** 单引号包裹；内部单引号用 '"'"' 拼接法转义（等价 '\''，但不含反斜杠） */
  private q(s: string): string {
    return `'${s.replace(/'/g, `'"'"'`)}'`;
  }

  /** UTF-8 → base64：把任意内容压成无引号/换行/空格的安全 token */
  private b64(s: string): string {
    return Buffer.from(s, 'utf8').toString('base64');
  }

  /** 把 SandboxResult 统一转换为工具返回值 */
  private formatResult(kind: string, input: string, result: SandboxResult): string {
    if (result.timedOut) {
      throw new Error(`${kind} timed out after ${this.options.timeoutMs}ms: ${input.slice(0, 200)}`);
    }

    const output = (result.stdout + result.stderr).trim();

    if (result.truncated) {
      return `${output}\n\n... (output truncated at ${this.options.maxOutputBytes} bytes)`;
    }

    if (!output) {
      return result.exitCode === 0
        ? `${kind} executed successfully with no output.`
        : `Error: ${kind.toLowerCase()} exited with code ${result.exitCode}`;
    }

    return output;
  }

  // ── File Operations ──────────────────────────────────────────────

  async executeFileRead(
    filePath: string,
    offset: number | undefined,
    limit: number | undefined,
    ctx: ToolExecutionContext,
  ): Promise<string> {
    const rel = this.toRel(ctx, filePath);
    let cmd = `cat -n ${this.q(rel)}`;   // cat -n 的 6 列行号 + Tab 与原 Node 版一致
    if (limit) {
      const start = offset && offset > 0 ? offset : 1;
      cmd += ` | sed -n ${this.q(`${start},${start + limit - 1}p`)}`;
    }
    const result = await this.runInSandbox(ctx, cmd);
    if (result.exitCode !== 0) return `Error: File not found: ${filePath}`;
    return result.stdout || '(empty file)';
  }

  async executeFileWrite(
    filePath: string,
    content: string,
    ctx: ToolExecutionContext,
  ): Promise<string> {
    const rel = this.toRel(ctx, filePath);
    const cmd =
      `mkdir -p ${this.q(path.posix.dirname(rel))} && ` +
      `printf '%s' ${this.q(this.b64(content))} | base64 -d > ${this.q(rel)}`;
    const result = await this.runInSandbox(ctx, cmd);
    if (result.exitCode !== 0) return `Error: ${result.stderr || result.stdout || 'write failed'}`;
    return `Successfully wrote ${content.split('\n').length} lines to ${filePath}`;
  }

  async executeFileEdit(
    filePath: string,
    oldString: string,
    newString: string,
    ctx: ToolExecutionContext,
  ): Promise<string> {
    const rel = this.toRel(ctx, filePath);
    // 单行 python：读文件 → base64 解码 old/new → 计数 → 唯一性校验 → 替换 → 写回。
    // (c==1) or sys.exit(...) 用短路求值实现「唯一才继续，否则带消息退出」。
    const script = [
      'import base64,pathlib,sys',
      `p=pathlib.Path(${this.q(rel)})`,
      't=p.read_text()',
      `o=base64.b64decode(${this.q(this.b64(oldString))}).decode()`,
      `n=base64.b64decode(${this.q(this.b64(newString))}).decode()`,
      'c=t.count(o)',
      `(c==1) or sys.exit('Error: The specified text was not found in the file.' if c==0 else 'Error: The specified text appears %d times in the file. Please provide more context to make it unique.'%c)`,
      'p.write_text(t.replace(o,n,1))',
      "print('Successfully edited (replaced 1 occurrence)')",
    ].join(';');
    const result = await this.runInSandbox(ctx, `python3 -c ${this.q(script)}`);
    if (result.exitCode !== 0) return result.stderr || result.stdout || 'Error: edit failed';
    return result.stdout.trim();
  }

  // ── Search ───────────────────────────────────────────────────────

  async executeGlob(
    pattern: string,
    searchPath: string | undefined,
    ctx: ToolExecutionContext,
  ): Promise<string> {
    // 只允许 glob 元字符 + 常见文件名字符，拒绝空白/引号/分号等
    const ALLOWED = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./*?{}[]-');
    if ([...pattern].some((c) => !ALLOWED.has(c))) {
      throw new Error(`非法 glob 模式：${pattern}`);
    }
    const baseRel = this.toRel(ctx, searchPath || '.'); // searchPath 已做越界校验
    const combined = path.posix.join(baseRel, pattern);
    // pattern 里允许出现 `..`（在 ALLOWED 白名单内），而 join 不会消掉它，因此
    // 组合后必须再验一次最终路径，挡住 ../../* 之类的逃逸。glob 元字符（*、?、[]、**）
    // 在 path.resolve 眼里只是普通文件名字符，不会改变目录层级，可安全复用 resolveInside。
    const combinedNative = combined.split('/').join(path.sep);
    const abs = this.scope.resolveInside(ctx.workspace, combinedNative); // 越界即抛
    const full = (path.relative(ctx.workspace, abs) || '.').split(path.sep).join('/');
    // 用 python 的 glob.glob(recursive=True)：支持 **、*、?、[]，且与 shell 种类无关
    // （direct 走 /bin/sh、bwrap 走 /bin/bash，避免依赖 bash 专属的 shopt/globstar）。
    const py = `import glob; [print(p) for p in sorted(glob.glob(${this.q(full)}, recursive=True))]`;
    const result = await this.runInSandbox(ctx, `python3 -c ${this.q(py)}`);
    if (result.exitCode !== 0) return `Error: ${result.stderr || result.stdout}`;
    const out = result.stdout.trim();
    return out || `No files found matching pattern: ${pattern}`;
  }

  async executeGrep(
    pattern: string,
    searchPath: string | undefined,
    include: string | undefined,
    ctx: ToolExecutionContext,
  ): Promise<string> {
    const rel = this.toRel(ctx, searchPath || '.');
    let cmd = `grep -rn --color=never`;
    if (include) cmd += ` --include=${this.q(include)}`;
    cmd += ` ${this.q(pattern)} ${this.q(rel)}`;
    const result = await this.runInSandbox(ctx, cmd);
    if (result.exitCode === 1) return `No matches found for pattern: ${pattern}`;   // grep 约定：1 = 无匹配
    if (result.exitCode !== 0) return `Error: ${result.stderr || result.stdout}`;
    const lines = result.stdout.trim().split('\n');
    if (lines.length > 100) return lines.slice(0, 100).join('\n') + `\n... (${lines.length - 100} more matches)`;
    return lines.join('\n');
  }

  // ── Execution ────────────────────────────────────────────────────

  async executeBash(command: string, ctx: ToolExecutionContext): Promise<string> {
    const result = await this.runInSandbox(ctx, command);
    return this.formatResult('Command', command, result);
  }

  async executePython(code: string, ctx: ToolExecutionContext): Promise<string> {
    const fileName = `script_${Date.now()}_${Math.random().toString(36).slice(2, 9)}.py`;
    const hostPath = this.scope.resolveInside(ctx.workspace, fileName); // 越界即抛错
    fs.writeFileSync(hostPath, code, { mode: 0o600 });

    try {
      const result = await this.runInSandbox(ctx, `python3 ${this.q(fileName)}`);
      return this.formatResult('Python script', code, result);
    } finally {
      fs.rmSync(hostPath, { force: true });
    }
  }

  // ── Web ──────────────────────────────────────────────────────────

  /**
   * Search the web via DuckDuckGo Search plugin。
   * 仍走宿主（目标为固定域名 DuckDuckGo，非任意 URL，SSRF 风险低）；
   * 若需彻底沙箱化，需把插件及 Python 依赖一并打入沙箱，暂列 P4 之后。
   */
  async executeWebSearch(query: string): Promise<string> {
    try {
      const { DuckDuckGoSearchProvider, formatSearchResults } =
        require('../plugins/duckduckgo-search/src/index');
      const provider = new DuckDuckGoSearchProvider();
      const results = await provider.search(query);
      return formatSearchResults(results);
    } catch (error: any) {
      if (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ENOENT') {
        return `Web search is not configured. Install the duckduckgo-search plugin:\n  cd plugins/duckduckgo-search && pip install -r requirements.txt`;
      }
      return `Error: Web search failed - ${error.message}`;
    }
  }

  /**
   * Fetch a URL and return its text content。
   * 走沙箱 curl（network: true）+ SSRF 校验，不再使用宿主 fetch。
   */
  async executeWebFetch(url: string, ctx: ToolExecutionContext): Promise<string> {
    let valid: URL;
    try {
      valid = await validateWebUrl(url);
    } catch (e) {
      return `Error: ${e instanceof Error ? e.message : String(e)}`;
    }

    const cmd =
      `curl -sS -f -L --max-redirs 5 --max-time 15 ` +
      `--proto '=http,https' --proto-redir '=http,https' ` +
      `-H 'User-Agent: Miniclaw/1.0' ${this.q(valid.toString())}`;
    const result = await this.runInSandbox(ctx, cmd, true); // network: true

    if (result.timedOut) return 'Error: Request timed out (15s limit)';
    if (result.exitCode === 28) return 'Error: Request timed out (15s limit)';
    if (result.exitCode === 22) return 'Error: HTTP request failed (non-2xx status)';
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      return `Error: fetch failed (exit ${result.exitCode})${detail ? `: ${detail.slice(0, 200)}` : ''}`;
    }

    const text = result.stdout;
    if (text.length > 100000) {
      return text.slice(0, 100000) + '\n\n... (content truncated)';
    }
    return text;
  }

  // ── Dispatch ─────────────────────────────────────────────────────

  /**
   * Execute specified tool
   * ctx 为 per-task 作用域，由 Agent 每次调用时透传
   */
  async execute(toolName: string, args: Record<string, any>, ctx: ToolExecutionContext): Promise<string> {
    switch (toolName) {
      case 'file_read':
        return this.executeFileRead(args.file_path, args.offset, args.limit, ctx);
      case 'file_write':
        return this.executeFileWrite(args.file_path, args.content, ctx);
      case 'file_edit':
        return this.executeFileEdit(args.file_path, args.old_string, args.new_string, ctx);
      case 'glob':
        return this.executeGlob(args.pattern, args.path, ctx);
      case 'grep':
        return this.executeGrep(args.pattern, args.path, args.include, ctx);
      case 'bash':
        return this.executeBash(args.command, ctx);
      case 'python':
        return this.executePython(args.code, ctx);
      case 'web_search':
        return this.executeWebSearch(args.query);
      case 'web_fetch':
        return this.executeWebFetch(args.url, ctx);
      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }
  }
}
