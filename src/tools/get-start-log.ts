import { z } from 'zod';
import type { PluginContext } from 'metro-mcp';
import { getSpawn } from '../process.js';
import { getLockPath, realpathProjectRoot } from '../state.js';

const inputSchema = z.object({
  lines: z
    .number()
    .int()
    .positive()
    .max(500)
    .optional()
    .default(200)
    .describe('How many trailing lines to return per stream (max 500)'),
  stream: z
    .enum(['stdout', 'stderr', 'both'])
    .optional()
    .default('both'),
  cwd: z.string().optional(),
});

interface StartLogResult {
  stdout: string[];
  stderr: string[];
  truncated: { stdout: boolean; stderr: boolean };
  available: boolean;
  reason: string;
}

export function registerMetroGetStartLog(ctx: PluginContext): void {
  ctx.registerTool('metro_get_start_log', {
    description:
      'Read the bounded stdout/stderr ring buffer of the Metro process this plugin started. Critical when Metro fails before its /events WebSocket comes up (bad metro.config.js, port conflict, dependency error).',
    parameters: inputSchema,
    annotations: {
      title: 'Get Metro start log',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args): Promise<StartLogResult> => {
      const cwd = await realpathProjectRoot(args.cwd ?? process.cwd());
      const lockPath = getLockPath(cwd);
      const entry = getSpawn(lockPath);

      if (entry === undefined) {
        return {
          stdout: [],
          stderr: [],
          truncated: { stdout: false, stderr: false },
          available: false,
          reason:
            'No spawned Metro recorded in this plugin instance. The buffer only exists for processes started via metro_start in the current MCP session.',
        };
      }

      const wantStdout = args.stream === 'stdout' || args.stream === 'both';
      const wantStderr = args.stream === 'stderr' || args.stream === 'both';

      const stdoutAll = wantStdout ? entry.stdoutBuffer.flush() : [];
      const stderrAll = wantStderr ? entry.stderrBuffer.flush() : [];

      const stdoutSlice = stdoutAll.slice(-args.lines);
      const stderrSlice = stderrAll.slice(-args.lines);

      return {
        stdout: stdoutSlice,
        stderr: stderrSlice,
        truncated: {
          stdout: stdoutAll.length > stdoutSlice.length,
          stderr: stderrAll.length > stderrSlice.length,
        },
        available: true,
        reason: 'OK',
      };
    },
  });
}
