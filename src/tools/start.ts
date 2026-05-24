import { z } from 'zod';
import type { PluginContext } from 'metro-mcp';
import { detectPackageManager, type PackageManager } from '../process.js';
import { spawnAndWaitMetro } from '../lifecycle.js';
import {
  deleteLock,
  getLockPath,
  realpathProjectRoot,
  resolvePortState,
} from '../state.js';

const DEFAULT_PORT = 8081;
const DEFAULT_HOST = 'localhost';
const DEFAULT_TIMEOUT_MS = 60_000;

const inputSchema = z.object({
  resetCache: z.boolean().optional().default(false).describe('Pass --reset-cache to Metro on start'),
  port: z.number().int().positive().optional().default(DEFAULT_PORT).describe('Port for the Metro dev server'),
  watchFolders: z.array(z.string()).optional().describe('Extra folders passed via --watchFolders'),
  packageManager: z
    .enum(['yarn', 'npm', 'pnpm', 'bun'])
    .optional()
    .describe('Package manager to invoke; auto-detected from lockfile if omitted'),
  waitForReady: z
    .boolean()
    .optional()
    .default(true)
    .describe('Block until Metro responds on /status before returning'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .default(DEFAULT_TIMEOUT_MS)
    .describe('Maximum time to wait for /status to become ready'),
  cwd: z
    .string()
    .optional()
    .describe('Project root (defaults to process.cwd() of the metro-mcp server)'),
});

type Ownership = 'plugin' | 'external';

interface StartResult {
  pid: number | null;
  port: number;
  ready: boolean;
  ownership: Ownership;
  alreadyRunning: boolean;
  cwd: string;
  command: string;
  statusUrl: string;
  lockPath: string;
  reason: string;
}

export function registerMetroStart(ctx: PluginContext): void {
  ctx.registerTool('metro_start', {
    description:
      'Spawn the Metro dev server for a React Native / Expo project. Idempotent: returns the existing process if one is already running on the requested port for this project.',
    parameters: inputSchema,
    annotations: {
      title: 'Start Metro',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args): Promise<StartResult> => {
      const cwd = await realpathProjectRoot(args.cwd ?? process.cwd());
      const pm: PackageManager = args.packageManager ?? (await detectPackageManager(cwd));
      const statusUrl = `http://${DEFAULT_HOST}:${args.port}/status`;
      const lockPath = getLockPath(cwd);

      const state = await resolvePortState(cwd, DEFAULT_HOST, args.port);

      switch (state.kind) {
        case 'ours_running':
          return {
            pid: state.lock.pid,
            port: state.lock.port,
            ready: true,
            ownership: 'plugin',
            alreadyRunning: true,
            cwd,
            command: state.lock.command,
            statusUrl,
            lockPath,
            reason: 'Metro already running and owned by this plugin.',
          };

        case 'ours_other_port':
          // Refuse to start a second Metro for the same project — overwriting
          // the lock would orphan the existing one.
          throw new Error(
            `This plugin already owns Metro on port ${state.lock.port} (pid ${state.lock.pid}) for this project. Stop it first or use that port.`,
          );

        case 'external_metro_same_project':
          return {
            pid: null,
            port: args.port,
            ready: true,
            ownership: 'external',
            alreadyRunning: true,
            cwd,
            command: '',
            statusUrl,
            lockPath,
            reason: `Metro already running on port ${args.port} for this project (started outside this plugin); not taking ownership.`,
          };

        case 'external_metro_other_project':
          throw new Error(
            `Port ${args.port} is serving Metro for a different project (${state.projectRoot}). Use another port or stop that Metro.`,
          );

        case 'external_metro_unknown_project':
          throw new Error(
            `Port ${args.port} is serving Metro that didn't echo a project root header. Refusing to claim ownership.`,
          );

        case 'port_taken_not_metro':
          throw new Error(
            `Port ${args.port} is occupied by a non-Metro process. Choose another port or stop the conflicting service.`,
          );

        case 'stale_lock_external_metro':
          // Lock is dead but port hosts a Metro we don't own. Clean the lock
          // (so subsequent calls don't keep tripping on it) and refuse to
          // spawn — we don't want to fight with the external Metro.
          ctx.logger.warn(
            `Stale lock removed; external Metro (project=${state.projectRoot ?? 'unknown'}) holds port ${args.port}.`,
          );
          await deleteLock(cwd);
          throw new Error(
            `Port ${args.port} hosts an external Metro for project ${state.projectRoot ?? 'unknown'}; not starting a duplicate.`,
          );

        case 'stale_lock_port_free':
          ctx.logger.info(`Cleaning stale lock (pid ${state.staleLock.pid} no longer alive).`);
          await deleteLock(cwd);
          break;

        case 'free':
          break;
      }

      ctx.logger.info(`Starting Metro on port ${args.port} (pm=${pm}, cwd=${cwd})`);
      const result = await spawnAndWaitMetro({
        cwd,
        port: args.port,
        resetCache: args.resetCache,
        watchFolders: args.watchFolders,
        packageManager: pm,
        waitForReady: args.waitForReady,
        timeoutMs: args.timeoutMs,
        host: DEFAULT_HOST,
      });

      return {
        pid: result.spawned.pid,
        port: args.port,
        ready: result.ready,
        ownership: 'plugin',
        alreadyRunning: false,
        cwd,
        command: result.command,
        statusUrl,
        lockPath,
        reason: result.ready
          ? 'Metro started and /status is healthy.'
          : 'Spawned (not waiting for /status).',
      };
    },
  });
}
