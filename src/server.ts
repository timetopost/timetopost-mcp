/** Builds the stdio MCP server: tools, version, instructions and the organization line on writes. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TimeToPostApi } from './api.js';
import { withOrgLine } from './org.js';
import { registerTools, WRITING_STYLE_GUIDELINE } from './tools.js';
import { VERSION } from './version.js';

export const ORG_INSTRUCTION =
  'Before the first write (draft, schedule, publish, approve, cancel, update or any change), call whoami and confirm the organization with the user. ' +
  'Write results name the organization they acted on. If it is not the one the user meant, stop and tell them.';

export function createServer(api: TimeToPostApi): McpServer {
  const server = new McpServer(
    { name: 'timetopost', version: VERSION },
    { instructions: `${ORG_INSTRUCTION}\n\n${WRITING_STYLE_GUIDELINE}` }
  );
  const writeApi = new AsyncLocalStorage<TimeToPostApi>();
  registerTools(withOrgLine(server, api, (bound, action) => writeApi.run(bound, action)), () => writeApi.getStore() ?? api);
  return server;
}
