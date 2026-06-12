import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, unlink, realpath, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Lock file describing a Metro process owned by this plugin.
 * Every field is a load-bearing piece of ownership identity. `metro_stop`
 * refuses to send signals unless every field still matches what's on the
 * system, so a stale lock can never accidentally kill an unrelated process.
 */
export interface LockFile {
  pid: number;
  /** Process group id; for detached spawns this equals `pid`. */
  pgid: number;
  port: number;
  /** Full command line we invoked. Secondary identity check during stop. */
  command: string;
  /** Resolved (realpath) project root at the time of start. */
  cwdRealpath: string;
  /** Process start time in epoch ms; protects against PID reuse. */
  pidStartTime: number;
  /** Wall-clock ms when our `metro_start` ran. */
  startedAt: number;
  /** Value of `X-React-Native-Project-Root` Metro echoes on `/status`, normalized via realpath. */
  statusFingerprint: string | null;
}

const LOCK_DIR = join(homedir(), '.cache', 'metro-mcp-plugin-lifecycle');

/** Stable per-project hash so two projects on the same machine don't clobber each other's locks. */
function projectHash(cwdRealpath: string): string {
  return createHash('sha1').update(cwdRealpath).digest('hex').slice(0, 16);
}

export function getLockPath(cwdRealpath: string): string {
  return join(LOCK_DIR, `${projectHash(cwdRealpath)}.json`);
}

/**
 * Read a lock file. A corrupt file is treated as a stale-lock condition
 * (returns null + best-effort delete) rather than propagating the parse error
 * up to callers — corrupt locks should never block start/stop.
 */
export async function readLock(cwdRealpath: string): Promise<LockFile | null> {
  const path = getLockPath(cwdRealpath);
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(raw) as LockFile;
  } catch {
    // Corrupt JSON — treat as no-lock and remove so we don't trip on it again.
    try {
      await unlink(path);
    } catch {
      // best-effort cleanup
    }
    return null;
  }
}

/**
 * Write a lock file atomically via temp + rename. This isn't a true mutex
 * (the read-decide-write window between resolvePortState and writeLock is
 * still racy), but it does guarantee that observers never see a half-written
 * lock — which would otherwise corrupt the next ownership check.
 */
export async function writeLock(lock: LockFile): Promise<void> {
  const path = getLockPath(lock.cwdRealpath);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(lock, null, 2), 'utf-8');
  await rename(tmp, path);
}

export async function deleteLock(cwdRealpath: string): Promise<void> {
  try {
    await unlink(getLockPath(cwdRealpath));
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Returns process start time in epoch ms, or null if the PID doesn't exist.
 * Uses `ps -o lstart=`, which is portable across macOS and Linux. Precision
 * is seconds-level — good enough to detect PID reuse (which happens on the
 * order of minutes or longer in practice).
 */
export async function getPidStartTime(pid: number): Promise<number | null> {
  try {
    // LC_ALL=C: `lstart` is rendered per LC_TIME; non-English locales produce
    // dates `new Date()` can't parse, which would fail every ownership check.
    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      env: { ...process.env, LC_ALL: 'C' },
    });
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const ms = new Date(trimmed).getTime();
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/** Best-effort fetch of process command line for stronger ownership matching. */
export async function getPidCommand(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'command=', '-p', String(pid)], {
      env: { ...process.env, LC_ALL: 'C' },
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/** True if a process with this PID currently exists. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Compare two `X-React-Native-Project-Root` values, normalising via realpath. */
async function projectRootsMatch(headerValue: string | null, expectedRealpath: string): Promise<boolean> {
  if (headerValue === null) return false;
  // Header may be the raw cwd Metro saw; realpath it for a fair comparison.
  let headerRealpath: string;
  try {
    headerRealpath = await realpath(headerValue);
  } catch {
    headerRealpath = headerValue;
  }
  return headerRealpath === expectedRealpath;
}

export type OwnershipResult =
  | { ok: true; lock: LockFile }
  | { ok: false; reason: string };

/**
 * Full ownership check: PID alive, start time unchanged, optionally command
 * matches the recorded command, and (if a fingerprint was recorded) Metro on
 * the locked port still belongs to our project.
 *
 * The reasoning is layered so we can short-circuit cheaply: kernel pid first,
 * then start time, then user-space probes.
 */
export async function validateOwnership(
  lock: LockFile,
  options: {
    /** When true, run the optional `ps` command-line comparison. */
    verifyCommand?: boolean;
    /** When true, probe `/status` and require the project root header to match. */
    verifyStatus?: boolean;
    /** Project root we expect the locked Metro to be serving. */
    expectedCwd?: string;
    host?: string;
  } = {},
): Promise<OwnershipResult> {
  if (!isPidAlive(lock.pid)) {
    return { ok: false, reason: `pid ${lock.pid} no longer exists` };
  }
  const currentStartTime = await getPidStartTime(lock.pid);
  if (currentStartTime === null) {
    return { ok: false, reason: `unable to read start time for pid ${lock.pid}` };
  }
  // Allow 2-second tolerance — `ps -o lstart=` is second-precision and our
  // recorded value may have lost sub-second precision in the original ps call too.
  if (Math.abs(currentStartTime - lock.pidStartTime) > 2000) {
    return {
      ok: false,
      reason: `pid ${lock.pid} start time changed (recorded=${lock.pidStartTime} current=${currentStartTime}); likely PID reuse`,
    };
  }
  if (options.verifyCommand === true) {
    const cmd = await getPidCommand(lock.pid);
    // We can't require exact equality — shells expand args differently — but
    // we can require the recorded command's first token (executable) to appear
    // in the running command, which catches the case of "lock points at npm
    // but pid is now a totally unrelated process".
    if (cmd !== null) {
      const firstToken = lock.command.split(/\s+/)[0] ?? '';
      if (firstToken.length > 0 && !cmd.includes(firstToken)) {
        return {
          ok: false,
          reason: `pid ${lock.pid} command "${cmd}" does not match recorded "${lock.command}"`,
        };
      }
    }
  }
  if (options.verifyStatus === true && options.expectedCwd !== undefined) {
    const host = options.host ?? 'localhost';
    const status = await probeMetroStatus(host, lock.port);
    if (!status.isMetro) {
      return { ok: false, reason: `Metro on port ${lock.port} no longer responds` };
    }
    const match = await projectRootsMatch(status.projectRoot, options.expectedCwd);
    if (!match) {
      return {
        ok: false,
        reason: `Metro on port ${lock.port} now serves project ${
          status.projectRoot ?? '(unknown)'
        }, not ${options.expectedCwd}`,
      };
    }
  }
  return { ok: true, lock };
}

export interface MetroStatusInfo {
  reachable: boolean;
  isMetro: boolean;
  /** `X-React-Native-Project-Root` header from Metro `/status`, or null. */
  projectRoot: string | null;
}

/**
 * Probe Metro `/status` to classify what's actually on the port: nothing,
 * some unrelated HTTP server, real Metro, or Metro for a specific project.
 *
 * Network timeout is cleared via `finally` to avoid leaking timers when fetch
 * fails synchronously (e.g. ECONNREFUSED resolves immediately).
 */
export async function probeMetroStatus(host: string, port: number): Promise<MetroStatusInfo> {
  const url = `http://${host}:${port}/status`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2000);
  try {
    const res = await fetch(url, { signal: ac.signal });
    const body = await res.text();
    const isMetro = body.trim() === 'packager-status:running';
    return {
      reachable: true,
      isMetro,
      projectRoot: res.headers.get('x-react-native-project-root'),
    };
  } catch {
    return { reachable: false, isMetro: false, projectRoot: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Classification of "what's on this port and how should I behave". */
export type PortState =
  | { kind: 'ours_running'; lock: LockFile }
  | { kind: 'ours_other_port'; lock: LockFile; rebuiltStatus: 'alive' | 'dead' }
  | { kind: 'external_metro_same_project'; projectRoot: string }
  | { kind: 'external_metro_other_project'; projectRoot: string }
  | { kind: 'external_metro_unknown_project' }
  | { kind: 'port_taken_not_metro' }
  | { kind: 'stale_lock_port_free'; staleLock: LockFile }
  | { kind: 'stale_lock_external_metro'; staleLock: LockFile; projectRoot: string | null }
  | { kind: 'free' };

/**
 * Combines lock + live process state + live port state to decide whether we
 * may spawn / kill / claim. The expanded state machine forces every caller to
 * deal with the "lock points at other port" and "external Metro for different
 * project" cases explicitly instead of silently overwriting.
 *
 * Identity-first: we determine "is this lock still ours" from PID + start time
 * alone (no `/status` round-trip), so a slow-booting or temporarily-hung Metro
 * does not get reclassified as "stale" and overwritten. `/status` is used
 * only to refine the answer once we already know the lock is live.
 */
export async function resolvePortState(
  cwdRealpath: string,
  host: string,
  port: number,
): Promise<PortState> {
  const lock = await readLock(cwdRealpath);
  const status = await probeMetroStatus(host, port);

  if (lock !== null) {
    // Identity-only check: PID alive + start time matches. Do NOT depend on
    // /status here — Metro may still be booting (no /status yet) and that
    // does not mean we should overwrite the lock.
    const identity = await validateOwnership(lock, {});

    if (identity.ok) {
      // Lock is genuinely alive.
      if (lock.port !== port) {
        // Different port — must NOT overwrite. Status of requested port is
        // informational only.
        return {
          kind: 'ours_other_port',
          lock,
          rebuiltStatus: status.isMetro ? 'alive' : 'dead',
        };
      }
      // Same port. If Metro answers and matches us — great. If Metro answers
      // for a DIFFERENT project on the same port, something stole the port:
      // surface as external_metro_other_project so the caller knows.
      if (status.isMetro) {
        if (status.projectRoot !== null) {
          const match = await projectRootsMatch(status.projectRoot, cwdRealpath);
          if (!match) {
            return {
              kind: 'external_metro_other_project',
              projectRoot: status.projectRoot,
            };
          }
        }
      }
      // Either /status confirms us, /status is silent (booting), or the
      // header is absent — in all these cases we still own the process.
      return { kind: 'ours_running', lock };
    }

    // Identity check failed — PID dead or reused. Now classify port.
    if (status.isMetro) {
      return {
        kind: 'stale_lock_external_metro',
        staleLock: lock,
        projectRoot: status.projectRoot,
      };
    }
    return { kind: 'stale_lock_port_free', staleLock: lock };
  }

  // No lock for this project hash — what's on the port?
  if (status.isMetro) {
    if (status.projectRoot === null) {
      return { kind: 'external_metro_unknown_project' };
    }
    const match = await projectRootsMatch(status.projectRoot, cwdRealpath);
    if (match) {
      return { kind: 'external_metro_same_project', projectRoot: status.projectRoot };
    }
    return { kind: 'external_metro_other_project', projectRoot: status.projectRoot };
  }
  if (status.reachable) {
    return { kind: 'port_taken_not_metro' };
  }
  return { kind: 'free' };
}

/** Resolves the project root to a real path, mirroring how the OS sees the directory. */
export async function realpathProjectRoot(cwd: string): Promise<string> {
  return realpath(cwd);
}
