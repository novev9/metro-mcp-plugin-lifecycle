import { spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { probeMetroStatus } from './state.js';

export type PackageManager = 'yarn' | 'npm' | 'pnpm' | 'bun';

/**
 * Detect which package manager the project uses by looking for its lockfile.
 * Falls back to npm — every Node install has it.
 */
export async function detectPackageManager(cwd: string): Promise<PackageManager> {
  const checks: Array<[string, PackageManager]> = [
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm'],
  ];
  for (const [file, pm] of checks) {
    try {
      await access(join(cwd, file));
      return pm;
    } catch {
      // not found, try next
    }
  }
  return 'npm';
}

export interface StartArgs {
  port: number;
  resetCache: boolean;
  watchFolders?: string[];
}

/**
 * Build the `<pm> start ...` argv. Each manager handles arg-forwarding
 * differently; npm needs `--` before script args.
 */
export function buildStartCommand(pm: PackageManager, args: StartArgs): { cmd: string; argv: string[] } {
  const startArgs: string[] = ['--port', String(args.port)];
  if (args.resetCache) startArgs.push('--reset-cache');
  if (args.watchFolders && args.watchFolders.length > 0) {
    startArgs.push('--watchFolders', args.watchFolders.join(','));
  }

  switch (pm) {
    case 'yarn':
      return { cmd: 'yarn', argv: ['start', ...startArgs] };
    case 'pnpm':
      return { cmd: 'pnpm', argv: ['start', ...startArgs] };
    case 'bun':
      return { cmd: 'bun', argv: ['run', 'start', ...startArgs] };
    case 'npm':
    default:
      return { cmd: 'npm', argv: ['start', '--', ...startArgs] };
  }
}

/**
 * Fixed-capacity line buffer. Retains the last N lines of stdout/stderr so
 * `metro_get_start_log` can surface early-failure output that happens before
 * Metro's `/events` WebSocket comes up.
 */
export class LineRingBuffer {
  private lines: string[] = [];
  private remainder = '';

  // Metro's bundling progress is \r-rewritten without a trailing \n. Without a
  // cap, `remainder` grows for the whole bundling session and every push
  // re-splits the accumulated string — O(n²) CPU burn (observed: 100% CPU,
  // 400MB RSS after hours of --reset-cache). \r counts as a separator and the
  // tail is hard-capped as a second line of defence.
  private static readonly MAX_REMAINDER = 8 * 1024;

  constructor(private readonly capacity: number) {}

  push(chunk: string): void {
    const combined = this.remainder + chunk;
    const parts = combined.split(/\r\n|\n|\r/);
    this.remainder = parts.pop() ?? '';
    if (this.remainder.length > LineRingBuffer.MAX_REMAINDER) {
      this.lines.push(this.remainder);
      this.remainder = '';
    }
    for (const line of parts) {
      this.lines.push(line);
      if (this.lines.length > this.capacity) this.lines.shift();
    }
    if (this.lines.length > this.capacity) {
      this.lines.splice(0, this.lines.length - this.capacity);
    }
  }

  flush(): string[] {
    return this.remainder.length > 0 ? [...this.lines, this.remainder] : [...this.lines];
  }

  get size(): number {
    return this.lines.length;
  }
}

/** Per-spawned-process state kept in plugin RAM. Keyed by lock path. */
export interface SpawnRegistryEntry {
  child: ChildProcess;
  pid: number;
  pgid: number;
  stdoutBuffer: LineRingBuffer;
  stderrBuffer: LineRingBuffer;
}

const registry = new Map<string, SpawnRegistryEntry>();

export function registerSpawn(lockPath: string, entry: SpawnRegistryEntry): void {
  registry.set(lockPath, entry);
}

export function getSpawn(lockPath: string): SpawnRegistryEntry | undefined {
  return registry.get(lockPath);
}

export function clearSpawn(lockPath: string): void {
  registry.delete(lockPath);
}

export function getAllSpawns(): Array<{ lockPath: string; entry: SpawnRegistryEntry }> {
  return Array.from(registry, ([lockPath, entry]) => ({ lockPath, entry }));
}

export interface SpawnedMetro {
  child: ChildProcess;
  pid: number;
  pgid: number;
  /** Resolves on the first `error` event (typically ENOENT for a missing PM). */
  errorPromise: Promise<Error | null>;
  /** Resolves with exit info when the child exits, regardless of cause. */
  exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stdoutBuffer: LineRingBuffer;
  stderrBuffer: LineRingBuffer;
}

/**
 * Spawn Metro in its own process group so signals can reach worker children.
 * Pipes stdout/stderr into ring buffers and exposes promises that resolve on
 * `error` (e.g. ENOENT from a missing `yarn`) and `exit`.
 *
 * Note: pipes mean the spawned process isn't truly independent of the host —
 * if the host dies its stdio pipes break and Metro will receive EPIPE on
 * write. The plugin compensates by installing a host-level signal handler
 * (see installHostCleanup) that explicitly kills the child group.
 */
export function spawnMetro(opts: {
  cmd: string;
  argv: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): SpawnedMetro {
  const child = spawn(opts.cmd, opts.argv, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stdoutBuffer = new LineRingBuffer(500);
  const stderrBuffer = new LineRingBuffer(500);

  child.stdout?.on('data', (chunk: Buffer) => stdoutBuffer.push(chunk.toString('utf-8')));
  child.stderr?.on('data', (chunk: Buffer) => stderrBuffer.push(chunk.toString('utf-8')));

  // Always attach an error listener BEFORE returning: without it, an async
  // 'error' from a missing executable would crash the metro-mcp host.
  const errorPromise = new Promise<Error | null>((resolve) => {
    child.once('error', resolve);
    child.once('exit', () => resolve(null));
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    },
  );

  // If the spawn itself never gave us a PID (very rare — kernel out of pids),
  // we can't tell anything apart from a failed spawn. Throw synchronously.
  if (child.pid === undefined) {
    throw new Error(`Failed to spawn ${opts.cmd}: no pid assigned`);
  }

  return {
    child,
    pid: child.pid,
    // For `detached: true`, the OS assigns a new process group whose id equals
    // the child PID. We snapshot it here for later signaling.
    pgid: child.pid,
    errorPromise,
    exitPromise,
    stdoutBuffer,
    stderrBuffer,
  };
}

export interface StopOpts {
  /** Skip graceful SIGTERM and go straight to SIGKILL. */
  force?: boolean;
  /** How long to wait between escalation steps. */
  stepTimeoutMs?: number;
  /** Optional probe: returns true if the resource being shut down still owns the port. */
  portStillOurs?: () => Promise<boolean>;
}

export interface StopResult {
  stopped: boolean;
  finalSignal: 'SIGTERM' | 'SIGINT' | 'SIGKILL' | 'none';
  steps: string[];
}

const sleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Graceful → forceful shutdown of a Metro process group.
 *
 * Each step re-checks (a) whether the leader PID is alive AND (b) optionally
 * whether the port still belongs to us. We escalate only if either is still
 * true, which catches the case where the wrapper process exited but a worker
 * still holds the port.
 */
export async function stopProcessGroup(
  pgid: number,
  pidToCheck: number,
  isAlive: (pid: number) => boolean,
  opts: StopOpts = {},
): Promise<StopResult> {
  const stepTimeoutMs = opts.stepTimeoutMs ?? 1500;
  const steps: string[] = [];

  const killGroup = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pgid, signal);
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      // ESRCH = no such process / group — already dead.
      if (code === 'ESRCH') return true;
      steps.push(`${signal} failed: ${code ?? 'unknown'}`);
      return false;
    }
  };

  const isStillRunning = async (): Promise<boolean> => {
    if (isAlive(pidToCheck)) return true;
    if (opts.portStillOurs !== undefined) return await opts.portStillOurs();
    return false;
  };

  if (!opts.force) {
    steps.push('SIGTERM → process group');
    killGroup('SIGTERM');
    await sleep(stepTimeoutMs);
    if (!(await isStillRunning())) {
      return { stopped: true, finalSignal: 'SIGTERM', steps };
    }

    steps.push('still running after SIGTERM — sending SIGINT');
    killGroup('SIGINT');
    await sleep(stepTimeoutMs);
    if (!(await isStillRunning())) {
      return { stopped: true, finalSignal: 'SIGINT', steps };
    }
  }

  steps.push('escalating to SIGKILL');
  killGroup('SIGKILL');
  await sleep(stepTimeoutMs);
  const survived = await isStillRunning();
  return {
    stopped: !survived,
    finalSignal: 'SIGKILL',
    steps: survived ? [...steps, 'process still alive after SIGKILL — manual intervention required'] : steps,
  };
}

let hostCleanupInstalled = false;

/**
 * Install a one-time SIGINT/SIGTERM/exit handler in the metro-mcp host
 * process so any spawned Metro children get killed before the host dies.
 *
 * Critical: simply adding a signal listener in Node disables default
 * termination. So after killing children we MUST re-raise the signal to
 * ourselves with a no-op listener removed, so the process actually exits.
 * Otherwise Ctrl+C in the terminal appears to do nothing.
 */
export function installHostCleanup(): void {
  if (hostCleanupInstalled) return;
  hostCleanupInstalled = true;

  const killChildren = (signal: NodeJS.Signals): void => {
    for (const { entry } of getAllSpawns()) {
      try {
        process.kill(-entry.pgid, signal);
      } catch {
        // best-effort
      }
    }
  };

  const makeHandler = (signal: 'SIGINT' | 'SIGTERM'): NodeJS.SignalsListener => {
    const handler: NodeJS.SignalsListener = (): void => {
      killChildren('SIGTERM');
      // Remove our handler and re-raise so Node's default action (terminate)
      // runs. If another listener (e.g. metro-mcp itself) is still attached,
      // it gets the signal too — that's intentional, we don't want to swallow it.
      process.removeListener(signal, handler);
      process.kill(process.pid, signal);
    };
    return handler;
  };

  process.on('SIGINT', makeHandler('SIGINT'));
  process.on('SIGTERM', makeHandler('SIGTERM'));
  // `exit` is synchronous; only sync work is meaningful here. No re-emit needed
  // because we're already on the way out.
  process.on('exit', () => killChildren('SIGTERM'));
}

/** Poll `/status` until the port is free, with a budget. */
export async function waitForPortFree(host: string, port: number, maxMs: number): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const status = await probeMetroStatus(host, port);
    if (!status.reachable) return true;
    await sleep(250);
  }
  return false;
}
