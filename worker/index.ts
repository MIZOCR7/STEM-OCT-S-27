import { handleRequest } from '../server/api';
import type { Env, ExecutionContext } from '../server/env';
import { runSync } from '../server/sync';

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      return handleRequest(request, env, ctx);
    }

    const asset = await env.ASSETS?.fetch(request);
    if (asset) return asset;
    return new Response('Not found', { status: 404 });
  },

  /**
   * Cron trigger, when the host provides one. The Sites deployer does not, so
   * the same work also runs on gallery requests and from `/api/sync`.
   */
  async scheduled(_event: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runSync(env, { force: true }).catch((error) => {
        console.error('[sync]', error instanceof Error ? error.message : error);
      }),
    );
  },
};
