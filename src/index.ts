import { definePlugin } from 'metro-mcp';
import { installHostCleanup } from './process.js';
import { registerMetroStart } from './tools/start.js';
import { registerMetroStop } from './tools/stop.js';
import { registerMetroRestart } from './tools/restart.js';
import { registerMetroBundleSmoke } from './tools/bundle-smoke.js';
import { registerMetroDiagnoseDuplicateReact } from './tools/diagnose-duplicate-react.js';
import { registerMetroGetStartLog } from './tools/get-start-log.js';

export default definePlugin({
  name: 'lifecycle',
  version: '0.1.0',
  description:
    'Own the Metro dev-server process: start/stop/restart with --reset-cache, bundle smoke check, duplicate-React diagnostics, and bounded start-log buffer.',
  async setup(ctx) {
    // Ensure spawned Metro processes get killed if the metro-mcp host exits
    // (Ctrl+C, MCP client disconnect, OOM). Idempotent across plugin reloads.
    installHostCleanup();

    registerMetroStart(ctx);
    registerMetroStop(ctx);
    registerMetroRestart(ctx);
    registerMetroBundleSmoke(ctx);
    registerMetroDiagnoseDuplicateReact(ctx);
    registerMetroGetStartLog(ctx);
    ctx.logger.info('metro-mcp-plugin-lifecycle ready (6 tools registered)');
  },
});
