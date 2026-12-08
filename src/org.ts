/** Appends the organization to the result of every tool that is not read-only. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { TimeToPostApi } from './api.js';

const UNKNOWN = 'Organization could not be confirmed. No action was sent. Call whoami before retrying.';
type Organization = { id: string; name: string };

export async function resolveOrganization(api: TimeToPostApi, timeoutMs = 5000): Promise<Organization | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    // Not cached: an unbound token follows the dashboard's workspace switcher.
    const me = await Promise.race([
      api.get('/api/auth/me', AbortSignal.timeout(timeoutMs)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    const org = (me?.data as { org?: { id?: string; name?: string } } | null | undefined)?.org;
    if (!me?.ok || typeof org?.name !== 'string' || !org.name.trim() || typeof org.id !== 'string' || !org.id.trim()) return null;
    return { id: org.id, name: org.name };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function orgLine(api: TimeToPostApi, timeoutMs = 5000): Promise<string> {
  const org = await resolveOrganization(api, timeoutMs);
  return org ? `Organization: ${JSON.stringify(org.name)} (id ${org.id})` : UNKNOWN;
}

type Handler = (...args: unknown[]) => Promise<{ content: unknown[] }>;

export function withOrgLine(server: McpServer, api: TimeToPostApi, runBound: (bound: TimeToPostApi, action: () => ReturnType<Handler>) => ReturnType<Handler>): McpServer {
  const register = server.registerTool.bind(server) as unknown as (n: string, c: unknown, h: Handler) => unknown;
  return {
    registerTool: (name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: Handler) => {
      if (config.annotations?.readOnlyHint !== false) return register(name, config, handler);
      return register(name, config, async (...args) => {
        const org = await resolveOrganization(api);
        if (!org) return { isError: true, content: [{ type: 'text', text: UNKNOWN }] };
        let bound: TimeToPostApi;
        try {
          bound = api.withOrganization(org.id);
        } catch {
          return { isError: true, content: [{ type: 'text', text: UNKNOWN }] };
        }
        const result = await runBound(bound, () => handler(...args));
        return { ...result, content: [...result.content, { type: 'text', text: `Organization: ${JSON.stringify(org.name)} (id ${org.id})` }] };
      });
    },
  } as unknown as McpServer;
}
