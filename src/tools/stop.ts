import { z } from 'zod';
import type { PluginContext } from 'metro-mcp';
import { stopOwnedMetro } from '../lifecycle.js';
import { realpathProjectRoot } from '../state.js';

const inputSchema = z.object({
  force: z
    .boolean()
    .optional()
    .default(false)
    .describe('Skip SIGTERM/SIGINT and go straight to SIGKILL'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .default(5_000)
    .describe('Total budget per shutdown step (SIGTERM → SIGINT → SIGKILL)'),
  cwd: z.string().optional().describe('Project root (defaults to process.cwd())'),
});

interface StopResult {
  stopped: boolean;
  pid: number | null;
  port: number | null;
  reason: string;
  finalSignal: 'SIGTERM' | 'SIGINT' | 'SIGKILL' | 'none';
  steps: string[];
}

export function registerMetroStop(ctx: PluginContext): void {
  ctx.registerTool('metro_stop', {
    description:
      'Stop the Metro process this plugin previously started. Validates PID, start time, recorded command, and that Metro on the locked port still serves this project before sending any signal.',
    parameters: inputSchema,
    annotations: {
      title: 'Stop Metro',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args): Promise<StopResult> => {
      const cwd = await realpathProjectRoot(args.cwd ?? process.cwd());
      ctx.logger.info(`Stopping Metro for ${cwd} (force=${args.force})`);
      return await stopOwnedMetro({
        cwd,
        host: 'localhost',
        force: args.force,
        timeoutMs: args.timeoutMs,
      });
    },
  });
}
