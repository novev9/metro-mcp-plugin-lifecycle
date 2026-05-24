import { z } from 'zod';
import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PluginContext } from 'metro-mcp';
import { detectPackageManager, type PackageManager } from '../process.js';
import { realpathProjectRoot } from '../state.js';

const execFileAsync = promisify(execFile);

const inputSchema = z.object({
  includePackageManagerWhy: z
    .boolean()
    .optional()
    .default(false)
    .describe('Run `yarn why react` / `npm ls react` / `pnpm why react` and include the output as evidence'),
  watchFolders: z
    .array(z.string())
    .optional()
    .describe('Additional roots to search (mirror Metro watchFolders). Relative paths are resolved against cwd.'),
  cwd: z.string().optional(),
});

interface ReactOccurrence {
  version: string;
  packageRoot: string;
  realpath: string;
  /** Where the package.json was found. */
  importPath: string;
}

type Severity = 'ok' | 'warning' | 'error';

interface DiagnoseResult {
  severity: Severity;
  summary: string;
  occurrences: ReactOccurrence[];
  searchedRoots: string[];
  evidence?: { tool: PackageManager; output: string };
}

const MAX_WALK_DEPTH = 6;

/**
 * Walk a directory looking for any `react/package.json`. Recurses into scoped
 * package roots (@scope/...) and into nested `node_modules` (where Yarn
 * workspaces, pnpm, and file:/link: deps hide duplicates).
 *
 * Uses `readdir` + `stat` rather than `withFileTypes` to stay compatible with
 * TS's Dirent<Buffer> default and to avoid losing entries on platforms whose
 * Dirent doesn't report `isSymbolicLink()` reliably.
 */
async function findReactPackages(rootDir: string, found: Set<string>, depth = MAX_WALK_DEPTH): Promise<void> {
  if (depth < 0) return;
  let names: string[];
  try {
    names = await readdir(rootDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const childPath = join(rootDir, name);
    let isDir = false;
    try {
      isDir = (await stat(childPath)).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;

    if (name === 'react') {
      const pkgPath = join(childPath, 'package.json');
      try {
        await access(pkgPath);
        found.add(pkgPath);
      } catch {
        // missing package.json — not a real package
      }
      continue;
    }

    if (name.startsWith('@')) {
      await findReactPackages(childPath, found, depth - 1);
      continue;
    }

    await findReactPackages(join(childPath, 'node_modules'), found, depth - 1);
  }
}

async function describeOccurrence(packageJsonPath: string): Promise<ReactOccurrence | null> {
  try {
    const raw = await readFile(packageJsonPath, 'utf-8');
    const pkg = JSON.parse(raw) as { name?: string; version?: string };
    if (pkg.name !== 'react' || pkg.version === undefined) return null;
    const packageRoot = dirname(packageJsonPath);
    const real = await realpath(packageRoot);
    return {
      version: pkg.version,
      packageRoot,
      realpath: real,
      importPath: packageJsonPath,
    };
  } catch {
    return null;
  }
}

function classify(occurrences: ReactOccurrence[]): { severity: Severity; summary: string } {
  if (occurrences.length === 0) {
    return {
      severity: 'error',
      summary: 'No react package found under any searched root. Metro will not bundle.',
    };
  }
  const realpaths = new Set(occurrences.map((o) => o.realpath));
  const versions = new Set(occurrences.map((o) => o.version));

  if (realpaths.size === 1) {
    return {
      severity: 'ok',
      summary: `Single React installation (${occurrences[0]!.version} at ${occurrences[0]!.realpath}).`,
    };
  }
  if (versions.size > 1) {
    return {
      severity: 'error',
      summary: `Multiple React VERSIONS reachable from Metro: ${Array.from(versions).join(', ')}. This will break hooks ("Cannot read property 'useRef' of null"). Hoist to one version.`,
    };
  }
  return {
    severity: 'warning',
    summary: `Single version (${Array.from(versions)[0]}) but ${realpaths.size} distinct physical installations. Likely Metro is bundling two copies — check metro.config.js resolver.blockList / extraNodeModules.`,
  };
}

/**
 * Parse `workspaces` field of the root package.json. Handles both array form
 * (`["packages/*"]`) and object form (`{ packages: [...] }`). Returns raw
 * glob entries; we don't expand globs here (would need a globber), but we do
 * resolve any literal directory references.
 */
async function readWorkspaceRoots(cwd: string): Promise<string[]> {
  try {
    const raw = await readFile(join(cwd, 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as {
      workspaces?: string[] | { packages?: string[] };
    };
    const list = Array.isArray(pkg.workspaces)
      ? pkg.workspaces
      : pkg.workspaces?.packages ?? [];
    const literal: string[] = [];
    for (const entry of list) {
      // Skip glob patterns (`packages/*`) — without a globber we can't expand
      // them. The walker will pick up reachable node_modules eventually from
      // workspaces/* via the root node_modules hoisting.
      if (entry.includes('*') || entry.includes('?')) continue;
      const absolute = isAbsolute(entry) ? entry : resolve(cwd, entry);
      literal.push(absolute);
    }
    return literal;
  } catch {
    return [];
  }
}

/**
 * Parse `dependencies`/`devDependencies` for `file:` and `link:` specifiers
 * and return their absolute targets. Local linked packages bring their own
 * `node_modules`, which is one of the most common ways duplicate React ends
 * up in a project (the linked package depends on `react` and gets its own
 * copy nested under itself).
 */
async function readLocalLinkedRoots(cwd: string): Promise<string[]> {
  try {
    const raw = await readFile(join(cwd, 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const roots: string[] = [];
    for (const spec of Object.values(all)) {
      if (typeof spec !== 'string') continue;
      const fileMatch = spec.match(/^(?:file|link):(.+)$/);
      if (fileMatch === null || fileMatch[1] === undefined) continue;
      const target = fileMatch[1];
      const absolute = isAbsolute(target) ? target : resolve(cwd, target);
      roots.push(absolute);
    }
    return roots;
  } catch {
    return [];
  }
}

async function gatherEvidence(pm: PackageManager, cwd: string): Promise<string> {
  const cmd: { exe: string; args: string[] } = (() => {
    switch (pm) {
      case 'yarn':
        return { exe: 'yarn', args: ['why', 'react'] };
      case 'pnpm':
        return { exe: 'pnpm', args: ['why', 'react'] };
      case 'bun':
        return { exe: 'bun', args: ['pm', 'ls'] };
      case 'npm':
      default:
        return { exe: 'npm', args: ['ls', 'react', '--all'] };
    }
  })();

  try {
    const { stdout } = await execFileAsync(cmd.exe, cmd.args, { cwd, maxBuffer: 5 * 1024 * 1024 });
    return stdout;
  } catch (err: unknown) {
    // `npm ls` exits non-zero whenever the tree is "unmet"; stdout is still useful.
    const e = err as { stdout?: string; stderr?: string; message?: string };
    if (e.stdout !== undefined && e.stdout.length > 0) return e.stdout;
    return e.stderr ?? e.message ?? 'package manager command failed';
  }
}

export function registerMetroDiagnoseDuplicateReact(ctx: PluginContext): void {
  ctx.registerTool('metro_diagnose_duplicate_react', {
    description:
      'Walk node_modules (plus watchFolders, workspaces, file:/link: deps) for duplicate React installations. Pure Node — no shell, no package-manager exec by default. Returns severity and structured occurrences.',
    parameters: inputSchema,
    annotations: {
      title: 'Diagnose duplicate React',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args): Promise<DiagnoseResult> => {
      const cwd = await realpathProjectRoot(args.cwd ?? process.cwd());

      const additionalRoots: string[] = [];

      // watchFolders: resolve relative paths against the SUPPLIED cwd, not
      // the MCP host's cwd (the host typically runs in the user's project root,
      // but we mustn't assume).
      if (args.watchFolders) {
        for (const folder of args.watchFolders) {
          const absolute = isAbsolute(folder) ? folder : resolve(cwd, folder);
          try {
            additionalRoots.push(await realpath(absolute));
          } catch {
            // skip missing
          }
        }
      }

      // Workspaces declared in the root package.json — covers Yarn/npm workspaces.
      for (const workspaceRoot of await readWorkspaceRoots(cwd)) {
        try {
          additionalRoots.push(await realpath(workspaceRoot));
        } catch {
          // skip missing
        }
      }

      // file:/link: deps — most common source of nested duplicate React.
      for (const linked of await readLocalLinkedRoots(cwd)) {
        try {
          additionalRoots.push(await realpath(linked));
        } catch {
          // skip missing
        }
      }

      const searchedRoots: string[] = [
        join(cwd, 'node_modules'),
        ...additionalRoots.map((r) => join(r, 'node_modules')),
      ];

      const found = new Set<string>();
      for (const root of searchedRoots) {
        await findReactPackages(root, found);
      }

      const occurrences: ReactOccurrence[] = [];
      for (const packageJsonPath of found) {
        const occ = await describeOccurrence(packageJsonPath);
        if (occ !== null) occurrences.push(occ);
      }

      const { severity, summary } = classify(occurrences);

      const result: DiagnoseResult = { severity, summary, occurrences, searchedRoots };

      if (args.includePackageManagerWhy) {
        const pm = await detectPackageManager(cwd);
        const output = await gatherEvidence(pm, cwd);
        result.evidence = { tool: pm, output: ctx.format.truncate(output, 4_000) };
      }

      return result;
    },
  });
}
