/**
 * Miniclaw Agent Core
 *
 * Core AI Agent implementation with Hook Architecture support.
 * Responsible for:
 *   1. Interacting with LLM to generate responses
 *   2. Parsing tool call requests from LLM
 *   3. Executing tools and collecting results
 *   4. Iterating until task completion
 *   5. Executing hooks at defined points for plugin integration
 *
 * Execution Flow:
 *   1. Send task and available tools to LLM
 *   2. If LLM returns tool calls, execute corresponding tools
 *   3. Return tool results to LLM for continued processing
 *   4. Repeat until LLM returns final result or max iterations reached
 *   5. Execute hooks throughout the flow for plugin integration
 */

import { LLMProvider } from './llm';
import { ToolExecutor, ToolExecutionContext } from './tools';
import { loadSandboxSettings, resolveSandbox, Sandbox, SandboxType, SandboxMode } from './sandbox';
import { tools } from './tools-schema';
import {
  ChatMessage,
  ContextBuilder,
  extractToolDescriptions,
  DEFAULT_SYSTEM_PROMPT,
  Context,
} from './prompt';
import { logger } from './logger';
import { HookManager, HookManagerImpl, HOOKS, BeforeExecuteContext } from './core/hooks';
import { MemoryHooks } from '@memory/hooks';
import { MemoryManager } from '@memory/manager';
import { SessionManager } from '@memory/session-manager';
import { LearningStorage } from './learning';
import path from 'path';

/**
 * Agent Configuration Interface
 * Defines all parameters needed for connecting to LLM and configuring hooks
 */
export interface AgentConfig {
  /** LLM provider name (deepseek, kimi, qwen, openai) */
  provider: string;
  /** LLM API key */
  apiKey?: string;
  /** OpenAI-compatible API base URL */
  baseURL?: string;
  /** System prompt defining the agent's identity and behavior */
  systemPrompt?: string;
  /** Feature-specific instructions */
  featurePrompts?: string[];

  // Sandbox Configuration
  /** 直接注入自定义沙箱，用于测试或高级用法 */
  sandbox?: Sandbox;
  /** 后端类型，默认 auto */
  sandboxType?: SandboxType;
  /** 执行模式，默认 command */
  sandboxMode?: SandboxMode;
  /** conversation workspace 根目录 */
  sandboxRoot?: string;
  /** 是否允许沙箱内联网，默认 false */
  sandboxAllowNet?: boolean;
  /** 任务结束后是否保留 workspace，默认 false */
  keepSandboxWorkspace?: boolean;

  // Memory Configuration (optional, for backward compatibility)
  /** Enable memory system hooks (default: true) */
  enableMemory?: boolean;
  /** Memory database path */
  memoryDbPath?: string;
  /** Memories directory path */
  memoriesDir?: string;
  /** Skills directory path */
  skillsDir?: string;
  /** Prompt memory character limit */
  promptMemoryCharLimit?: number;

  // Learning Configuration (skill system)
  /** Enable learning system (skills extraction & loading, default: true) */
  enableLearning?: boolean;
  /** Skills database file path (default: <skillsDir>/skills.db) */
  skillsDbPath?: string;

  // Hook Configuration
  /** Optional: Use existing HookManager */
  hookManager?: HookManager;
}

/**
 * Task Execution Result Interface
 */
export interface ExecuteResult {
  /** Whether execution was successful */
  success: boolean;
  /** Task execution result content */
  result?: string;
  /** Error message (when execution fails) */
  error?: string;
  /** Execution time (milliseconds) */
  executionTime: number;
}

/**
 * Task Progress Event Types
 * - thinking: LLM is analyzing task
 * - executing: Tool is being executed
 * - tool_result: Tool execution completed
 * - completed: Task completed
 */
export type ProgressStage = 'thinking' | 'executing' | 'tool_result' | 'completed';

/**
 * Progress Event Interface
 * Used for streaming task execution progress
 */
export interface ProgressEvent {
  /** Current progress stage */
  stage: ProgressStage;
  /** Stage description message */
  message?: string;
  /** Executed tool name */
  tool?: string;
  /** Tool arguments */
  args?: Record<string, unknown>;
  /** Tool execution result */
  toolResult?: string;
}

/**
 * Progress Callback Type
 * Used to receive progress updates during task execution
 */
type ProgressCallback = (event: ProgressEvent) => void;

/**
 * Maximum iterations
 * Prevents infinite loops, controls the number of interaction rounds between agent and LLM
 */
const MAX_ITERATIONS = 50;

/**
 * Execution Context
 * Tracks state during task execution
 */
interface ExecutionContext {
  /** Current iteration count */
  turnCount: number;
  /** Total tool calls made */
  toolCallCount: number;
  /** Current conversation ID (set by MemoryHooks) */
  conversationId?: string;
  /** per-task 沙箱作用域（workspace + 可选 persistent 句柄），由 beginScope 建立 */
  scope?: ToolExecutionContext;
}

/**
 * Agent Class
 * Core AI Agent implementation with Hook Architecture support.
 * Executes hooks at defined points for plugin integration (Memory, Logger, Monitor, etc.)
 *
 * Usage:
 *   // Simple usage (backward compatible)
 *   const agent = new Agent({ provider: 'openai', apiKey: '...' });
 *   await agent.execute("Write me a hello world program");
 *
 *   // With custom hooks
 *   const hookManager = new HookManagerImpl();
 *   // Register custom hooks...
 *   const agent = new Agent({ provider: 'openai', hookManager });
 *   await agent.runLoop(task, onProgress);
 *
 *   // With memory system
 *   const agent = new Agent({
 *     provider: 'openai',
 *     enableMemory: true,
 *     memoryDbPath: './data/miniclaw.db'
 *   });
 */
export class Agent {
  private llm: LLMProvider;
  private toolExecutor: ToolExecutor;
  private hookManager: HookManager;
  private config: AgentConfig;
  private systemPrompt: string;
  private featurePrompts: string[];

  /**
   * Constructor
   * @param config Agent configuration including LLM provider, authentication info, and hook settings
   */
  constructor(config: AgentConfig) {
    this.config = config;
    this.llm = new LLMProvider(config);

    const settings = loadSandboxSettings({
      type: config.sandboxType,
      mode: config.sandboxMode,
      root: config.sandboxRoot,
      allowNet: config.sandboxAllowNet,
      keepWorkspace: config.keepSandboxWorkspace,
    });

    this.toolExecutor = new ToolExecutor(
      () => (config.sandbox ? Promise.resolve(config.sandbox) : resolveSandbox(settings)),
      {
        sandboxRoot: settings.root,
        keepWorkspace: settings.keepWorkspace,
        allowNet: settings.allowNet,
        timeoutMs: settings.timeoutMs,
        maxOutputBytes: settings.maxOutputBytes,
        mode: settings.mode,
      },
    );

    this.systemPrompt = config.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    this.featurePrompts = config.featurePrompts || [];

    // Initialize or use provided HookManager
    this.hookManager = config.hookManager || new HookManagerImpl();

    // Initialize Memory Hooks if enabled
    if (config.enableMemory !== false) {
      this.initializeMemoryHooks();
    }

    logger.info('[Agent] Initialized with hook-based architecture');
  }

  /**
   * Ensure directories exist for memory system
   * Creates required directories if they don't exist
   */
  private ensureDirectoriesExist(dbPath: string, memoriesDir: string, skillsDir: string): void {
    const fs = require('fs');
    const path = require('path');

    // Create database directory
    const dbDir = path.dirname(dbPath);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
      logger.info(`[Agent] Created directory: ${dbDir}`);
    }

    // Create memories directory
    const resolvedMemoriesDir = path.resolve(memoriesDir);
    if (!fs.existsSync(resolvedMemoriesDir)) {
      fs.mkdirSync(resolvedMemoriesDir, { recursive: true });
      logger.info(`[Agent] Created directory: ${resolvedMemoriesDir}`);
    }

    // Create skills directory
    const resolvedSkillsDir = path.resolve(skillsDir);
    if (!fs.existsSync(resolvedSkillsDir)) {
      fs.mkdirSync(resolvedSkillsDir, { recursive: true });
      logger.info(`[Agent] Created directory: ${resolvedSkillsDir}`);
    }
  }

  /**
   * Initialize Memory Hooks
   * Sets up MemoryManager, SessionManager, and MemoryHooks
   */
  private initializeMemoryHooks(): void {
    try {
      const dbPath = this.config.memoryDbPath || './data/miniclaw.db';
      const memoriesDir = this.config.memoriesDir || './.miniclaw/memories';
      const skillsDir = this.config.skillsDir || './.miniclaw/skills';

      // Ensure required directories exist
      this.ensureDirectoriesExist(dbPath, memoriesDir, skillsDir);

      // Initialize MemoryManager (llmProvider is optional for MemoryManager)
      const memoryManager = new MemoryManager({
        dbPath,
        memoriesDir,
        skillsDir,
        promptMemoryCharLimit: this.config.promptMemoryCharLimit || 3575
      });

      // Initialize SessionManager
      const sessionManager = new SessionManager(memoryManager);

      // Initialize LearningStorage (skills DB) if learning is enabled
      const learningStorage = this.config.enableLearning !== false
        ? new LearningStorage(this.config.skillsDbPath || path.join(skillsDir, 'skills.db'))
        : undefined;

      // Create and register MemoryHooks, injecting the learning components
      // so SkillLoader / LearningTriggers / KnowledgeExtractor get constructed.
      const memoryHooks = new MemoryHooks(
        memoryManager,
        sessionManager,
        learningStorage,
        this.llm,
      );
      memoryHooks.registerTo(this.hookManager);

      logger.info('[Agent] Memory hooks registered');
    } catch (error) {
      logger.warn('[Agent] Failed to initialize memory hooks:', error as Error);
      // Don't fail the entire agent if memory hooks fail
    }
  }

  /**
   * Get the HookManager instance
   * Used for external hook registration
   */
  getHookManager(): HookManager {
    return this.hookManager;
  }

  /**
   * Estimate token count for messages
   * Rough estimation: ~4 characters per token
   */
  private estimateTokens(messages: ChatMessage[]): number {
    const chars = messages.map(m => m.content || '').join('').length;
    return Math.ceil(chars / 4);
  }

  /**
   * Create the base Context for a task: identity prompt + feature prompts + tool
   * descriptions. Stable/dynamic sections and history start empty; hooks and
   * runLoop populate them in place.
   */
  private createBaseContext(): Context {
    return {
      systemPrompt: this.systemPrompt,
      featurePrompts: this.featurePrompts,
      toolDescriptions: extractToolDescriptions(tools),
      stableSections: [],
      dynamicSections: [],
      history: [],
    };
  }

  /**
   * Run Agent Loop (with Hook support)
   * Core execution loop with hook execution at key points
   *
   * Loop Logic:
   *   1. Materialize the Context into messages (system + history + current task)
   *   2. Execute beforeLLMCall hook
   *   3. Send context and available tools to LLM
   *   4. Execute afterLLMCall hook
   *   5. If LLM returns tool calls:
   *        a. Record assistant message (with tool_calls) in history
   *        b. For each tool call: beforeToolCall hook → execute tool → afterToolCall hook
   *        c. Append tool result to history
   *   6. If no tool calls, return LLM's response content as final result
   *   7. Repeat steps 2-6 until max iterations reached
   *
   * @param input            Task description
   * @param onProgress       Progress callback function for real-time execution progress
   * @param externalContext  Optional ExecutionContext to reuse. When provided (from
   *                         executeTaskInternal), the caller observes the real
   *                         turnCount/toolCallCount/conversationId after the loop.
   * @param ctx              Optional task Context to reuse (from executeTaskInternal);
   *                         falls back to a fresh base Context when omitted.
   * @returns Task execution result (LLM's final response content)
   */
  public async runLoop(
    input: string,
    onProgress?: ProgressCallback,
    externalContext?: ExecutionContext,
    ctx?: Context
  ): Promise<string> {
    // When an external context is provided (from executeTaskInternal), reuse it so the
    // caller observes the real turnCount/toolCallCount/conversationId after the loop.
    const executionContext: ExecutionContext = externalContext || {
      turnCount: 0,
      toolCallCount: 0,
      conversationId: undefined
    };

    // Use the task's Context when provided (from executeTaskInternal); otherwise
    // fall back to a fresh base Context for direct runLoop calls.
    const context = ctx ?? this.createBaseContext();

    // Seed the conversation with the user's task message.
    context.history.push({ role: 'user', content: input });

    while (executionContext.turnCount < MAX_ITERATIONS) {
      executionContext.turnCount++;
      onProgress?.({ stage: 'thinking', message: `Iteration ${executionContext.turnCount}: Thinking...` });

      const allMessages = new ContextBuilder(context).build();

      // ===== Hook: beforeLLMCall =====
      await this.hookManager.executeAsync(HOOKS.BEFORE_LLM_CALL, {
        taskId: `task-${Date.now()}`,
        conversationId: executionContext.conversationId,
        messages: allMessages,
        model: this.config.provider,
        estimatedTokens: this.estimateTokens(allMessages)
      }).catch(err => {
        logger.warn('[Agent] beforeLLMCall hook error:', err as Error);
      });

      logger.debug(
        `LLM Call, Iteration ${executionContext.turnCount} (${allMessages.length} messages)\n` +
        allMessages.map(m =>
          `role: ${m.role}` +
          `\ncontent: ${m.content || ''}` +
          (m.tool_calls ? `\ntool_calls: ${JSON.stringify(m.tool_calls)}` : '') +
          (m.tool_call_id ? `\ntool_call_id: ${m.tool_call_id}` : '')
        ).join('\n\n')
      );

      // ===== Call LLM =====
      const llmStart = Date.now();
      const response = await this.llm.generateResponse(allMessages, tools);
      const llmDuration = Date.now() - llmStart;

      logger.debug(`LLM Response, Iteration ${executionContext.turnCount}`, {
        content: response.content || '(empty)',
        toolCalls: response.toolCalls?.map(tc => ({
          name: tc.function.name,
          arguments: tc.function.arguments,
        })),
      });

      // ===== Hook: afterLLMCall =====
      await this.hookManager.executeAsync(HOOKS.AFTER_LLM_CALL, {
        taskId: `task-${Date.now()}`,
        conversationId: executionContext.conversationId,
        requestMessages: allMessages,
        response: {
          content: response.content || '',
          model: this.config.provider,
          usage: { total_tokens: this.estimateTokens(allMessages) }
        },
        duration: llmDuration,
        cached: false,
        success: true
      }).catch(err => {
        logger.warn('[Agent] XXX hook error:', err as Error);
      });

      if (response.toolCalls && response.toolCalls.length > 0) {
        // Record assistant message with tool calls
        logger.debug(`toolCalls: ${JSON.stringify(response.toolCalls)}`);
        context.history.push({
          role: 'assistant',
          content: response.content || '',
          tool_calls: response.toolCalls,
        });

        // Execute tools and record results as proper tool messages
        for (const toolCall of response.toolCalls) {
          const toolName = toolCall.function.name;
          const args = JSON.parse(toolCall.function.arguments);
          const toolStartTime = Date.now();

          // ===== Hook: beforeToolCall =====
          await this.hookManager.executeAsync(HOOKS.BEFORE_TOOL_CALL, {
            taskId: `task-${Date.now()}`,
            conversationId: executionContext.conversationId,
            toolName,
            toolArguments: args,
            timestamp: toolStartTime
          }).catch(err => {
            logger.warn('[Agent] XXX hook error:', err as Error);
          });

          onProgress?.({
            stage: 'executing',
            message: `Executing ${toolName}`,
            tool: toolName,
            args,
          });

          let result: string;
          let success = true;

          try {
            result = await this.toolExecutor.execute(toolName, args, executionContext.scope!);
            logger.debug(`Tool ${toolName} result`, result);
            onProgress?.({
              stage: 'tool_result',
              message: `Tool ${toolName} completed`,
              tool: toolName,
              toolResult: result,
            });
          } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            result = `Error: ${errorMsg}`;
            success = false;
            onProgress?.({
              stage: 'tool_result',
              message: `Tool ${toolName} failed: ${errorMsg}`,
              tool: toolName,
              toolResult: result,
            });
          }

          const toolDuration = Date.now() - toolStartTime;
          executionContext.toolCallCount++;

          // ===== Hook: afterToolCall =====
          await this.hookManager.executeAsync(HOOKS.AFTER_TOOL_CALL, {
            taskId: `task-${Date.now()}`,
            conversationId: executionContext.conversationId,
            toolName,
            toolArguments: args,
            result: { output: result, error: success ? '' : result },
            duration: toolDuration,
            success,
            errorMessage: success ? '' : result
          }).catch(err => {
            logger.warn('[Agent] XXX hook error:', err as Error);
          });

          context.history.push({
            role: 'tool',
            content: result,
            tool_call_id: toolCall.id,
          });
        }
      } else {
        // Final response — no tool calls
        context.history.push({ role: 'assistant', content: response.content });
        onProgress?.({ stage: 'completed', message: 'Task completed' });
        return response.content;
      }
    }

    logger.warn('Max iterations reached');
    const maxReachedMsg = "Max iterations reached. Stopping execution.";
    onProgress?.({ stage: 'completed', message: maxReachedMsg });
    return maxReachedMsg;
  }

  /**
   * Execute Task (CLI Entry)
   * Uses console.log to output execution progress, suitable for CLI interaction scenarios
   *
   * @param task  Task description
   * @param userId Optional user ID for memory system
   */
  async execute(task: string, userId?: string): Promise<void> {
    const onProgress = (event: ProgressEvent) => {
      switch (event.stage) {
        case 'thinking':
          logger.info(`Thinking: ${event.message}`);
          break;
        case 'executing':
          logger.info(`Executing ${event.tool}: ${JSON.stringify(event.args)}\n`);
          break;
        case 'tool_result':
          logger.info(`Tool Result:\n${event.toolResult}\n`);
          break;
        case 'completed':
          break;
      }
    };

    const result = await this.executeTaskInternal(task, userId, onProgress);
    logger.info(`Task completed, result: ${result}`);
  }

  /**
   * Execute Task Internal (Shared Logic)
   * Core task execution logic shared by execute() and executeTask()
   *
   * @param task        Task description
   * @param userId      Optional user ID for memory system
   * @param onProgress  Progress callback (optional)
   * @returns Task execution result (LLM's final response content)
   */
  private async executeTaskInternal(
    task: string,
    userId?: string,
    onProgress?: ProgressCallback
  ): Promise<string> {
    const taskId = `task-${Date.now()}`;
    const startTime = Date.now();

    logger.info(`Executing task:\n${task}`);

    // 提升到 try 外，供 finally 回收使用
    let scopeCtx: ToolExecutionContext | undefined;

    try {
      // ===== Hook: beforeExecute =====
      // Keep a reference to the context object so the conversationId started by
      // MemoryHooks survives to seed runLoop (fixes NULL conversation_id rows).
      const beforeExecuteContext: BeforeExecuteContext = {
        taskId,
        userId,
        task,
        timestamp: startTime
      };
      await this.hookManager.executeAsync(HOOKS.BEFORE_EXECUTE, beforeExecuteContext).catch(err => {
        logger.warn('[Agent] beforeExecute hook error:', err as Error);
      });

      // Execution state shared with runLoop: seeded with the conversation started by
      // MemoryHooks, and populated with real turnCount/toolCallCount during the loop.
      const execContext: ExecutionContext = {
        turnCount: 0,
        toolCallCount: 0,
        conversationId: beforeExecuteContext.conversationId
      };

      // 建立 per-task 作用域（workspace + 可选 persistent 沙箱），
      // 挂到 execContext.scope —— 绝不存进共享单例。
      scopeCtx = await this.toolExecutor.beginScope(execContext.conversationId ?? taskId);
      execContext.scope = scopeCtx;

      const ctx = this.createBaseContext();

      // ===== Hook: afterStableContext =====
      const stableContextState = {
        taskId,
        userId,
        task,
        context: ctx,
        contextType: 'stable' as const,
        tokenCount: this.estimateTokens(new ContextBuilder(ctx).build()),
        cached: true
      };
      await this.hookManager.executeAsync(HOOKS.AFTER_STABLE_CONTEXT, stableContextState).catch(err => {
        logger.warn('[Agent] afterStableContext hook error:', err as Error);
      });

      // ===== Hook: afterDynamicContext =====
      const dynamicContextState = {
        taskId,
        userId,
        task,
        context: ctx,
        contextType: 'dynamic' as const,
        tokenCount: this.estimateTokens(new ContextBuilder(ctx).build()),
      };
      await this.hookManager.executeAsync(HOOKS.AFTER_DYNAMIC_CONTEXT, dynamicContextState).catch(err => {
        logger.warn('[Agent] afterDynamicContext hook error:', err as Error);
      });

      // Execute main loop
      const result = await this.runLoop(task, onProgress, execContext, ctx);

      // ===== Hook: afterExecute =====
      await this.hookManager.executeAsync(HOOKS.AFTER_EXECUTE, {
        taskId,
        userId,
        conversationId: execContext.conversationId,
        task,
        result,
        duration: Date.now() - startTime,
        success: true,
        turnCount: execContext.turnCount,
        toolCallCount: execContext.toolCallCount
      }).catch(err => {
        logger.warn('[Agent] afterExecute hook error:', err as Error);
      });

      return result;
    } catch (error) {
      // ===== Hook: onError =====
      await this.hookManager.executeAsync(HOOKS.ON_ERROR, {
        taskId,
        conversationId: undefined,
        error: error as Error,
        phase: 'unknown'
      }).catch(err => {
        logger.warn('[Agent] onError hook error:', err as Error);
      });
      throw error;
    } finally {
      // 无论成功失败都回收 scope：关常驻沙箱（若有）+ 清理 workspace（受 keepWorkspace 控制）
      if (scopeCtx) await this.toolExecutor.endScope(scopeCtx);
    }
  }

  /**
   * Update Agent Configuration
   * Updates the agent configuration and recreates the LLM provider if needed
   *
   * @param newConfig Partial configuration to update
   */
  updateConfig(newConfig: Partial<AgentConfig>): void {
    this.config = { ...this.config, ...newConfig };
    this.llm = new LLMProvider(this.config);
  }

  /**
   * Execute Task (Server Entry)
   * Provides stateless task execution, suitable for HTTP server scenarios
   *
   * This method wraps the execute method to provide structured execution results
   *
   * @param task        Task description
   * @param userId      Optional user ID for memory system
   * @param taskConfig  Optional task-specific configuration override
   * @param onProgress  Progress callback (optional), used for streaming task execution progress
   * @returns Execution result containing success, result/error and executionTime
   */
  async executeTask(
    task: string,
    userId?: string,
    taskConfig?: Partial<AgentConfig>,
    onProgress?: ProgressCallback
  ): Promise<ExecuteResult> {
    const startTime = Date.now();

    try {
      // Update configuration if task-specific config is provided
      if (taskConfig) {
        this.updateConfig(taskConfig);
      }

      onProgress?.({ stage: 'thinking', message: `Analyzing task: ${task}` });

      // Call the shared execution logic
      const result = await this.executeTaskInternal(task, userId, onProgress);

      return {
        success: true,
        result,
        executionTime: Date.now() - startTime,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : '';
      return {
        success: false,
        error: `Error: ${errorMsg}${stack ? '\nStack: ' + stack : ''}`,
        executionTime: Date.now() - startTime,
      };
    }
  }
}
