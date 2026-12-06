#!/usr/bin/env node

/**
 * Miniclaw CLI Entry Point
 * 
 * Provides command-line interface with two running modes:
 * 1. execute command - Execute a single task directly
 * 2. server command - Start HTTP server
 * 3. providers command - List available LLM providers and their configuration status
 * 
 * Usage:
 *   miniclaw "<task>"                    # Execute task directly
 *   miniclaw execute "<task>"            # Execute with subcommand
 *   miniclaw server -k <api-key>         # Start HTTP server
 *   miniclaw providers                   # List available LLM providers and their configuration status
 */

import { Command } from 'commander';
import { Agent } from '@src/agent';
import { startServer } from '@src/server';
import { getDefaultProvider } from '@llm/config';
import { listConfiguredProviders, getApiKeyEnvVars } from '@llm/env-api-keys';
import { getGlobalModels } from '@llm/registry';

/**
 * CLI program main object
 * Configures global options and subcommands
 */
const program = new Command();

program
  .name('miniclaw')
  .description('A minimal AI agent that orchestrates LLMs and tools to complete tasks')
  .version('1.0.0')
  .enablePositionalOptions()
  .option('--config <path>', 'Path to a miniclaw.json config file (auto-discovered if omitted)');

/**
 * Configure a command to run a single task with the LLM agent.
 * Shared by the `execute` subcommand and the default command (`miniclaw "<task>"`).
 *
 * Options:
 *   -p, --provider <provider>  LLM provider (deepseek, kimi, qwen, openai)
 *   -k, --llm-api-key <key>    LLM API key
 *   -b, --llm-base-url <url>   OpenAI-compatible API base URL
 */
function defineTaskRunner(command: Command): void {
  command
    .argument('<task>', 'The task for the AI agent to complete')
    .option('-p, --provider <provider>', 'LLM provider (deepseek, ...)', getDefaultProvider())
    .option('-k, --llm-api-key <key>', 'API key for the LLM provider')
    .option('-b, --llm-base-url <url>', 'Base URL for OpenAI-compatible APIs')
    .option('--sandbox <type>', 'Sandbox backend: auto|bwrap|docker|direct', 'auto')
    .option('--sandbox-mode <mode>', 'Execution mode: command|persistent', 'command')
    .option('--sandbox-root <dir>', 'Root directory for conversation workspaces')
    .option('--sandbox-allow-net', 'Allow network access inside the sandbox', false)
    .action(async (task: string, options: any) => {
      try {
        const llmApiKey = options.llmApiKey || process.env.LLM_API_KEY;
        if (!llmApiKey) {
          console.error('Error: --llm-api-key is required (or set LLM_API_KEY environment variable)');
          process.exit(1);
        }

        const agent = new Agent({
          provider: options.provider,
          apiKey: llmApiKey,
          baseURL: options.llmBaseUrl,
          sandboxType: options.sandbox,
          sandboxMode: options.sandboxMode,
          sandboxRoot: options.sandboxRoot,
          sandboxAllowNet: options.sandboxAllowNet,
        });

        // 'cli-user' is the documented default user id for CLI usage (see schema.ts)
        await agent.execute(task, 'cli-user');
        // Explicit exit: memory/SQLite handles keep the event loop alive otherwise
        process.exit(0);
      } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}

/**
 * Execute subcommand
 * Execute AI task directly, LLM analyzes and calls tools to complete the task
 */
defineTaskRunner(
  program.command('execute').description('Execute a task directly')
);

/**
 * Providers subcommand
 * List available LLM providers and their configuration status
 */
program
  .command('providers')
  .description('List available LLM providers and their configuration status')
  .action(() => {
    const configured = listConfiguredProviders();
    console.log('Configured providers (have API key):');
    if (configured.length === 0) {
      console.log('  (none)');
    } else {
      for (const id of configured) {
        console.log(`  - ${id} (${getApiKeyEnvVars(id).filter((v) => process.env[v]).join(', ')})`);
      }
    }
    console.log('\nRegistered providers:');
    const models = getGlobalModels();
    const providers = models.getProviders();
    if (providers.length === 0) {
      console.log('  (none loaded — providers register on first use)');
    } else {
      for (const p of providers) {
        const modelsList = p.getModels().map((m) => m.id).join(', ');
        console.log(`  - ${p.id}: ${p.getModels().length} model(s) [${modelsList}]`);
      }
    }
    console.log(`\nDefault provider: ${getDefaultProvider()}`);
  });

/**
 * Server subcommand
 * Start HTTP server providing REST API
 * 
 * Options:
 *   -p, --port <port>              Listen port, default: 3000
 *   -h, --host <host>              Bind address, default: 0.0.0.0
 *   -k, --api-key <key>            Server authentication API key (required)
 *   -t, --timeout <ms>            Default timeout, default: 120000ms
 *   -c, --max-concurrent <n>      Max concurrent tasks, default: 5
 *   --provider <provider>          Default LLM provider
 *   --default-api-key <key>        Default LLM API key
 *   --default-base-url <url>       Default LLM base URL
 * 
 * Environment Variables:
 *   MINICLAW_API_KEY               Server authentication key (can also be set via -k)
 */
program
  .command('server')
  .description('Start miniclaw HTTP server')
  .passThroughOptions()
  .option('-p, --port <port>', 'Port to listen', '3000')
  .option('-h, --host <host>', 'Host to bind', '0.0.0.0')
  .option('-k, --api-key <key>', 'API key for authentication (required)')
  .option('-t, --timeout <ms>', 'Default timeout in milliseconds', '120000')
  .option('-c, --max-concurrent <n>', 'Maximum concurrent tasks', '5')
  .option('--provider <provider>', 'Default LLM provider', getDefaultProvider())
  .option('--llm-api-key <key>', 'Default LLM API key')
  .option('-b, --llm-base-url <url>', 'Base URL for OpenAI-compatible APIs')
  .option('--sandbox <type>', 'Sandbox backend: auto|bwrap|docker|direct', 'auto')
  .option('--sandbox-mode <mode>', 'Execution mode: command|persistent', 'command')
  .option('--sandbox-root <dir>', 'Root directory for conversation workspaces')
  .option('--sandbox-allow-net', 'Allow network access inside the sandbox', false)
  .action(async (options: any) => {
    const apiKey = options.apiKey || process.env.MINICLAW_API_KEY;
    if (!apiKey) {
      console.error('Error: --api-key is required (or set MINICLAW_API_KEY environment variable)');
      process.exit(1);
    }

    const llmApiKey = options.llmApiKey || process.env.LLM_API_KEY;
    if (!llmApiKey) {
      console.error('Error: --llm-api-key is required (or set LLM_API_KEY environment variable)');
      process.exit(1);
    }

    startServer({
      port: parseInt(options.port),
      host: options.host,
      apiKey: apiKey,
      defaultTimeout: parseInt(options.timeout),
      maxConcurrent: parseInt(options.maxConcurrent),
      provider: options.provider,
      llmApiKey: llmApiKey,
      llmBaseURL: options.llmBaseUrl,
      sandbox: options.sandbox,
      sandboxMode: options.sandboxMode,
      sandboxRoot: options.sandboxRoot,
      sandboxAllowNet: options.sandboxAllowNet,
    });
  });

/**
 * Default command (when no subcommand)
 * Shortcut: miniclaw "<task>" is equivalent to miniclaw execute "<task>"
 */
defineTaskRunner(program);

program.parse();
