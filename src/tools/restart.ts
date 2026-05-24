import { z } from 'zod';
import type { PluginContext } from 'metro-mcp';
import { detectPackageManager, type PackageManager } from '../process.js';
import { spawnAndWaitMetro, stopOwnedMetro, waitForReleased } from '../lifecycle.js';
import { realpathProjectRoot } from '../state.js';

const DEFAULT_HOST = 'localhost';
const DEFAULT_PORT = 8081;
const DEFAULT_TIMEOUT_MS = 60_000;

const inputSchema = z.object({
  resetCache: z
    .boolean()
    .optional()
    .default(false)
    .describe('Pass --reset-cache to the new Metro after stopping the old one'),
  port: z.number().int().positive().optional().default(DEFAULT_PORT),
  watchFolders: z.array(z.string()).optional(),
  packageManager: z.enum(['yarn', 'npm', 'pnpm', 'bun']).optional(),
  timeoutMs: z.number().int().positive().optional().default(DEFAULT_TIMEOUT_MS),
  cwd: z.string().optional(),
});

interface RestartResult {
  stopped: boolean;
  started: boolean;
  pid: number | null;
  port: number;
  ready: boolean;
  reason: string;
}

export function registerMetroRestart(ctx: PluginContext): void {
  ctx.registerTool('metro_restart', {
    description:
      'Stop the Metro this plugin owns (if any) and start a fresh one. resetCache=true invalidates Metro caches — needed after blockList / resolver / native dep changes.',
    parameters: inputSchema,
    annotations: {
      title: 'Restart Metro',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: async (args): Promise<RestartResult> => {
      const cwd = await realpathProjectRoot(args.cwd ?? process.cwd());
      const pm: PackageManager = args.packageManager ?? (await detectPackageManager(cwd));

      ctx.logger.info(`Restart: stop phase`);
      const stop = await stopOwnedMetro({ cwd, host: DEFAULT_HOST, force: false, timeoutMs: 1_500 });
      if (!stop.stopped && stop.finalSignal !== 'none') {
        return {
          stopped: false,
          started: false,
          pid: stop.pid,
          port: args.port,
          ready: false,
          reason: `Failed to stop existing Metro: ${stop.steps.join('; ')}`,
        };
      }

      const released = await waitForReleased(DEFAULT_HOST, args.port, 5_000);
      if (!released) {
        return {
          stopped: true,
          started: false,
          pid: null,
          port: args.port,
          ready: false,
          reason: `Port ${args.port} did not become free after stopping Metro.`,
        };
      }

      ctx.logger.info(`Restart: start phase (resetCache=${args.resetCache})`);
      const start = await spawnAndWaitMetro({
        cwd,
        port: args.port,
        resetCache: args.resetCache,
        watchFolders: args.watchFolders,
        packageManager: pm,
        waitForReady: true,
        timeoutMs: args.timeoutMs,
        host: DEFAULT_HOST,
      });

      return {
        stopped: true,
        started: true,
        pid: start.spawned.pid,
        port: args.port,
        ready: start.ready,
        reason: start.ready
          ? `Metro restarted${args.resetCache ? ' with --reset-cache' : ''} and is healthy.`
          : `Spawned but /status did not become ready within ${args.timeoutMs}ms.`,
      };
    },
  });
}
