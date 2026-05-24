import { realpath } from 'node:fs/promises';
import {
  buildStartCommand,
  clearSpawn,
  getSpawn,
  installHostCleanup,
  registerSpawn,
  spawnMetro,
  stopProcessGroup,
  waitForPortFree,
  type PackageManager,
  type SpawnedMetro,
} from './process.js';
import {
  deleteLock,
  getLockPath,
  getPidStartTime,
  isPidAlive,
  probeMetroStatus,
  readLock,
  validateOwnership,
  writeLock,
  type LockFile,
} from './state.js';

export type ReadyOutcome =
  | { ready: true; projectRoot: string }
  | { ready: false; reason: 'timeout' | 'other_project'; observed: string | null };

/**
 * Poll Metro `/status` until either:
 *   • `packager-status:running` with a header that realpath-matches the
 *     expected project root → ready;
 *   • a Metro for a *different* project answers — give up immediately, no
 *     amount of polling will make it match;
 *   • the timeout budget runs out → timeout.
 */
export async function pollUntilReady(
  host: string,
  port: number,
  expectedProjectRoot: string,
  timeoutMs: number,
): Promise<ReadyOutcome> {
  const deadline = Date.now() + timeoutMs;
  const pollEveryMs = 500;
  while (Date.now() < deadline) {
    const status = await probeMetroStatus(host, port);
    if (status.isMetro && status.projectRoot !== null) {
      let observedRealpath: string;
      try {
        observedRealpath = await realpath(status.projectRoot);
      } catch {
        observedRealpath = status.projectRoot;
      }
      if (observedRealpath === expectedProjectRoot) {
        return { ready: true, projectRoot: observedRealpath };
      }
      // Wrong project — polling longer won't help.
      return { ready: false, reason: 'other_project', observed: observedRealpath };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollEveryMs));
  }
  return { ready: false, reason: 'timeout', observed: null };
}

export interface SpawnAndWaitArgs {
  cwd: string;
  port: number;
  resetCache: boolean;
  watchFolders?: string[];
  packageManager: PackageManager;
  waitForReady: boolean;
  timeoutMs: number;
  host: string;
}

export interface SpawnAndWaitResult {
  spawned: SpawnedMetro;
  lock: LockFile;
  ready: boolean;
  command: string;
}

/**
 * The core "start" primitive used by both `metro_start` and `metro_restart`.
 *
 * Guarantees:
 *   • An ENOENT (missing package manager) surfaces as a thrown Error, never
 *     as an unhandled EventEmitter error.
 *   • If readiness fails (timeout or wrong-project), the spawned process
 *     group is killed and the lock file is removed before throwing — no
 *     orphan processes, no stale lock to confuse the next call.
 *   • Lock is written only after the child actually starts; statusFingerprint
 *     is backfilled once Metro echoes its project root.
 */
export async function spawnAndWaitMetro(args: SpawnAndWaitArgs): Promise<SpawnAndWaitResult> {
  installHostCleanup();

  const { cmd, argv } = buildStartCommand(args.packageManager, {
    port: args.port,
    resetCache: args.resetCache,
    watchFolders: args.watchFolders,
  });
  const command = `${cmd} ${argv.join(' ')}`;
  const lockPath = getLockPath(args.cwd);

  const spawned = spawnMetro({ cmd, argv, cwd: args.cwd });

  // Race the early `error` event against a tiny delay so we surface ENOENT
  // synchronously instead of writing a lock for a stillborn process.
  const earlyError = await Promise.race([
    spawned.errorPromise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
  ]);
  if (earlyError !== null) {
    throw new Error(`Failed to spawn ${cmd}: ${earlyError.message}`);
  }

  const pidStartTime = (await getPidStartTime(spawned.pid)) ?? Date.now();
  const lock: LockFile = {
    pid: spawned.pid,
    pgid: spawned.pgid,
    port: args.port,
    command,
    cwdRealpath: args.cwd,
    pidStartTime,
    startedAt: Date.now(),
    statusFingerprint: null,
  };
  await writeLock(lock);
  registerSpawn(lockPath, {
    child: spawned.child,
    pid: spawned.pid,
    pgid: spawned.pgid,
    stdoutBuffer: spawned.stdoutBuffer,
    stderrBuffer: spawned.stderrBuffer,
  });

  // Auto-clean lock if Metro exits on its own (crash, manual kill from shell).
  spawned.exitPromise.then(async () => {
    const current = await readLock(args.cwd);
    if (current !== null && current.pid === spawned.pid) {
      await deleteLock(args.cwd);
    }
    clearSpawn(lockPath);
  });

  if (!args.waitForReady) {
    return { spawned, lock, ready: false, command };
  }

  // Race the ready poll against the child's own exit — a fast-failing
  // `npm start` (config error, missing script) exits in seconds, no point
  // waiting the full readiness budget.
  type RaceOutcome =
    | { kind: 'ready'; projectRoot: string }
    | { kind: 'not_ready'; reason: 'timeout' | 'other_project'; observed: string | null }
    | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null };

  const raceResult = await Promise.race<RaceOutcome>([
    pollUntilReady(args.host, args.port, args.cwd, args.timeoutMs).then((o) =>
      o.ready
        ? ({ kind: 'ready', projectRoot: o.projectRoot } as const)
        : ({ kind: 'not_ready', reason: o.reason, observed: o.observed } as const),
    ),
    spawned.exitPromise.then(
      (e) => ({ kind: 'exited', code: e.code, signal: e.signal }) as const,
    ),
  ]);

  if (raceResult.kind === 'ready') {
    await writeLock({ ...lock, statusFingerprint: raceResult.projectRoot });
    return { spawned, lock, ready: true, command };
  }

  // Either child exited, timed out, or another project's Metro on our port
  // — clean up so the agent isn't surprised by a zombie process later.
  await terminateSpawnedLeak(lockPath, spawned, args.cwd);

  if (raceResult.kind === 'exited') {
    const stderrTail = spawned.stderrBuffer.flush().slice(-20).join('\n');
    throw new Error(
      `Metro process exited prematurely (code=${raceResult.code ?? 'null'}, signal=${raceResult.signal ?? 'none'}) before becoming ready. Last stderr: ${stderrTail.slice(0, 600)}`,
    );
  }
  if (raceResult.reason === 'other_project') {
    throw new Error(
      `Port ${args.port} is now serving Metro for "${raceResult.observed ?? 'unknown'}" instead of "${args.cwd}". The spawned process has been terminated.`,
    );
  }
  const stdoutTail = spawned.stdoutBuffer.flush().slice(-20).join('\n');
  const stderrTail = spawned.stderrBuffer.flush().slice(-20).join('\n');
  throw new Error(
    `Metro spawned (pid ${spawned.pid}) but did not become ready within ${args.timeoutMs}ms. Spawned process terminated. Last stdout: ${stdoutTail.slice(0, 400)} Last stderr: ${stderrTail.slice(0, 400)}`,
  );
}

/** Kill a freshly-spawned but unready Metro and clean up lock+registry. */
async function terminateSpawnedLeak(
  lockPath: string,
  spawned: SpawnedMetro,
  cwd: string,
): Promise<void> {
  try {
    process.kill(-spawned.pgid, 'SIGTERM');
  } catch {
    // best-effort
  }
  // Brief escalation in case SIGTERM is ignored.
  await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
  if (isPidAlive(spawned.pid)) {
    try {
      process.kill(-spawned.pgid, 'SIGKILL');
    } catch {
      // best-effort
    }
  }
  await deleteLock(cwd);
  clearSpawn(lockPath);
}

export interface StopArgs {
  cwd: string;
  host: string;
  force: boolean;
  timeoutMs: number;
}

export interface StopMetroResult {
  stopped: boolean;
  pid: number | null;
  port: number | null;
  reason: string;
  finalSignal: 'SIGTERM' | 'SIGINT' | 'SIGKILL' | 'none';
  steps: string[];
}

/**
 * The core "stop" primitive used by both `metro_stop` and `metro_restart`.
 *
 * Walks through full ownership validation (PID + start time + recorded
 * command + Metro fingerprint on `/status`) before sending any signal. If
 * the lock is stale (PID dead or claimed by something unrelated) we just
 * clean the lock and return — no signals sent.
 */
export async function stopOwnedMetro(args: StopArgs): Promise<StopMetroResult> {
  const lockPath = getLockPath(args.cwd);
  const lock = await readLock(args.cwd);

  if (lock === null) {
    return {
      stopped: false,
      pid: null,
      port: null,
      reason: 'No lock file — this plugin does not own a Metro process for this project.',
      finalSignal: 'none',
      steps: [],
    };
  }

  // For stop we MUST NOT require /status — Metro may be booting, hung, or
  // started with waitForReady=false. Identity alone (PID + start time +
  // recorded command) is enough to safely signal: it can't accidentally
  // target a different process.
  const ownership = await validateOwnership(lock, {
    verifyCommand: true,
  });

  if (!ownership.ok) {
    // Lock no longer owns anything — clean up but do NOT send signals.
    const entry = getSpawn(lockPath);
    entry?.child.stdout?.destroy();
    entry?.child.stderr?.destroy();
    clearSpawn(lockPath);
    await deleteLock(args.cwd);
    return {
      stopped: true,
      pid: lock.pid,
      port: lock.port,
      reason: `Lock cleaned without sending signals: ${ownership.reason}`,
      finalSignal: 'none',
      steps: [`stale lock removed (${ownership.reason})`],
    };
  }

  if (lock.cwdRealpath !== args.cwd) {
    return {
      stopped: false,
      pid: lock.pid,
      port: lock.port,
      reason: `cwd mismatch: lock has ${lock.cwdRealpath}, current is ${args.cwd}. Refusing to kill.`,
      finalSignal: 'none',
      steps: [],
    };
  }

  // Probe used between escalation steps: "does Metro on our port still answer
  // and still match our project?" — catches the "leader exited but workers
  // still hold the port" race.
  const portStillOurs = async (): Promise<boolean> => {
    const status = await probeMetroStatus(args.host, lock.port);
    if (!status.isMetro) return false;
    if (status.projectRoot === null) return false;
    try {
      const observed = await realpath(status.projectRoot);
      return observed === args.cwd;
    } catch {
      return false;
    }
  };

  const result = await stopProcessGroup(lock.pgid, lock.pid, isPidAlive, {
    force: args.force,
    stepTimeoutMs: args.timeoutMs,
    portStillOurs,
  });

  if (result.stopped) {
    // Destroy streams FIRST so we have the handle, then drop from registry.
    const entry = getSpawn(lockPath);
    entry?.child.stdout?.destroy();
    entry?.child.stderr?.destroy();
    clearSpawn(lockPath);
    await deleteLock(args.cwd);
  }

  return {
    stopped: result.stopped,
    pid: lock.pid,
    port: lock.port,
    reason: result.stopped
      ? 'Metro process group terminated; lock cleaned.'
      : 'Metro process survived all escalation steps — manual intervention required.',
    finalSignal: result.finalSignal,
    steps: result.steps,
  };
}

/** Wait for the OS to release the port after a stop, with a budget. */
export async function waitForReleased(host: string, port: number, maxMs: number): Promise<boolean> {
  return await waitForPortFree(host, port, maxMs);
}
