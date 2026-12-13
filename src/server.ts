import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { OdooClient, type OdooClientOptions } from './odoo/client.js';
import { registerTools } from './tools/odoo.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: OdooClient;
  clientOptions?: OdooClientOptions;
}

let defaultClient: OdooClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): OdooClient {
  defaultClient ??= new OdooClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'odoo',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new OdooClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
