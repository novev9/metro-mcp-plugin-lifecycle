import { z } from 'zod';
import type { PluginContext } from 'metro-mcp';

const platformSchema = z.enum(['ios', 'android', 'web']);
const presetSchema = z.enum(['quick', 'release', 'full']);

const inputSchema = z.object({
  preset: presetSchema
    .optional()
    .describe(
      'Shortcut for common matrices. When set, overrides explicit entries/platforms/dev/minify. quick=ios+dev=true; release=ios+android×dev=false+minify=true; full=ios+android×[dev,prod].',
    ),
  entries: z.array(z.string()).optional().default(['index']).describe('Entry filenames without extension (e.g. ["index"])'),
  platforms: z.array(platformSchema).optional().default(['ios']),
  dev: z.array(z.boolean()).optional().default([false]),
  minify: z.boolean().optional(),
});

interface BundleErrorInfo {
  type: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
}

interface SmokeOneResult {
  entry: string;
  platform: 'ios' | 'android' | 'web';
  dev: boolean;
  minify: boolean | undefined;
  ok: boolean;
  timingMs: number;
  httpStatus: number;
  sizeBytes: number;
  errors?: BundleErrorInfo[];
}

interface SmokeResult {
  resolved: {
    entries: string[];
    platforms: Array<'ios' | 'android' | 'web'>;
    dev: boolean[];
    minify: boolean | undefined;
    preset: 'quick' | 'release' | 'full' | null;
  };
  totalMs: number;
  okCount: number;
  failCount: number;
  results: SmokeOneResult[];
}

/**
 * Metro's `formatBundlingError` shape. Top-level fields are populated for
 * single errors; `errors[]` carries one or more entries when Metro batches
 * resolution / transform failures. Field availability varies by error type,
 * so every field is optional.
 */
interface MetroErrorBody {
  type?: string;
  name?: string;
  message?: string;
  filename?: string;
  lineNumber?: number;
  columnNumber?: number;
  column?: number;
  originModulePath?: string;
  errors?: Array<{
    description?: string;
    message?: string;
    filename?: string;
    lineNumber?: number;
    columnNumber?: number;
    column?: number;
  }>;
}

function expandPreset(preset: 'quick' | 'release' | 'full'): {
  entries: string[];
  platforms: Array<'ios' | 'android' | 'web'>;
  dev: boolean[];
  minify: boolean | undefined;
} {
  switch (preset) {
    case 'quick':
      return { entries: ['index'], platforms: ['ios'], dev: [true], minify: undefined };
    case 'release':
      return { entries: ['index'], platforms: ['ios', 'android'], dev: [false], minify: true };
    case 'full':
      return { entries: ['index'], platforms: ['ios', 'android'], dev: [true, false], minify: undefined };
  }
}

function parseMetroErrors(parsed: MetroErrorBody, fallbackBody: string): BundleErrorInfo[] {
  const out: BundleErrorInfo[] = [];

  // Metro's batched-error shape: `errors: [{ description, filename, lineNumber, ... }]`.
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    for (const e of parsed.errors) {
      const message = e.description ?? e.message ?? '';
      if (message.length === 0 && parsed.message === undefined) continue;
      const info: BundleErrorInfo = {
        type: parsed.type ?? parsed.name ?? 'BundleError',
        message: message.length > 0 ? message : (parsed.message ?? ''),
      };
      if (e.filename !== undefined) info.file = e.filename;
      if (e.lineNumber !== undefined) info.line = e.lineNumber;
      const col = e.columnNumber ?? e.column;
      if (col !== undefined) info.column = col;
      out.push(info);
    }
    if (out.length > 0) return out;
  }

  // Single-error shape: top-level type/message/filename/lineNumber.
  if (parsed.type !== undefined || parsed.name !== undefined || parsed.message !== undefined) {
    const info: BundleErrorInfo = {
      type: parsed.type ?? parsed.name ?? 'BundleError',
      message: parsed.message ?? '',
    };
    const file = parsed.filename ?? parsed.originModulePath;
    if (file !== undefined) info.file = file;
    if (parsed.lineNumber !== undefined) info.line = parsed.lineNumber;
    const col = parsed.columnNumber ?? parsed.column;
    if (col !== undefined) info.column = col;
    return [info];
  }

  // Couldn't parse a structured error — return the raw body, truncated.
  return [
    {
      type: 'BundleError',
      message: fallbackBody.length > 600 ? `${fallbackBody.slice(0, 600)}...` : fallbackBody,
    },
  ];
}

async function smokeOne(
  ctx: PluginContext,
  entry: string,
  platform: 'ios' | 'android' | 'web',
  dev: boolean,
  minify: boolean | undefined,
): Promise<SmokeOneResult> {
  const params = new URLSearchParams({ platform, dev: String(dev) });
  if (minify !== undefined) params.set('minify', String(minify));
  const path = `/${entry}.bundle?${params.toString()}`;

  const startedAt = Date.now();
  let res: Response;
  try {
    res = await ctx.metro.fetch(path);
  } catch (err: unknown) {
    const timingMs = Date.now() - startedAt;
    return {
      entry,
      platform,
      dev,
      minify,
      ok: false,
      timingMs,
      httpStatus: 0,
      sizeBytes: 0,
      errors: [
        {
          type: 'NetworkError',
          message: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }

  // Drain into a buffer so we get a true byte count via Buffer.byteLength.
  // `body.length` would count characters, not bytes — UTF-8 sources skew that.
  const body = await res.text();
  const timingMs = Date.now() - startedAt;
  const sizeBytes = Buffer.byteLength(body, 'utf-8');

  if (res.ok) {
    return { entry, platform, dev, minify, ok: true, timingMs, httpStatus: res.status, sizeBytes };
  }

  let parsed: MetroErrorBody | null = null;
  try {
    parsed = JSON.parse(body) as MetroErrorBody;
  } catch {
    // Non-JSON body — parseMetroErrors will fall back to a truncated raw message.
  }
  const errors = parsed !== null ? parseMetroErrors(parsed, body) : [{ type: 'BundleError', message: ctx.format.truncate(body, 600) }];

  return { entry, platform, dev, minify, ok: false, timingMs, httpStatus: res.status, sizeBytes, errors };
}

export function registerMetroBundleSmoke(ctx: PluginContext): void {
  ctx.registerTool('metro_bundle_smoke', {
    description:
      'Request one or more bundle URLs from Metro to verify they compile. Returns timing, status, size (bytes), and parsed Metro error metadata per combination. Bundle bodies are never returned.',
    parameters: inputSchema,
    annotations: {
      title: 'Metro bundle smoke test',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args): Promise<SmokeResult> => {
      const resolved: SmokeResult['resolved'] = args.preset !== undefined
        ? { ...expandPreset(args.preset), preset: args.preset }
        : {
            entries: args.entries,
            platforms: args.platforms,
            dev: args.dev,
            minify: args.minify,
            preset: null,
          };

      const overallStart = Date.now();
      const results: SmokeOneResult[] = [];
      for (const entry of resolved.entries) {
        for (const platform of resolved.platforms) {
          for (const dev of resolved.dev) {
            const r = await smokeOne(ctx, entry, platform, dev, resolved.minify);
            results.push(r);
          }
        }
      }
      const totalMs = Date.now() - overallStart;
      const okCount = results.filter((r) => r.ok).length;
      const failCount = results.length - okCount;

      return { resolved, totalMs, okCount, failCount, results };
    },
  });
}
