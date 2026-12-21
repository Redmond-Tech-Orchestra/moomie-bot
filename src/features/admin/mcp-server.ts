import type { Express, Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  getActiveEvents,
  getAllEvents,
  getOpenItemsForEvent,
  getAllOpenItems,
  getStaleItems,
  getOrphanItems,
  getItemsForEvent,
} from '../tracker/store.js';
import {
  getRecentAudit,
  getAuditStats,
} from './audit-store.js';
import { getRecentLogs, createLogger } from '../../logger.js';
import { redactSecrets } from '../../redact.js';
import { isDirectLoopbackRequest } from './request-origin.js';

const log = createLogger('MCP');

/** Serialize tool output, scrubbing secrets as a last line of defense. */
function textContent(data: unknown): { type: 'text'; text: string } {
  return { type: 'text', text: redactSecrets(JSON.stringify(data, null, 2)) };
}

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'moomie-observer',
    version: '1.0.0',
  });

  // ─── Tools ───────────────────────────────────────────────────────────────

  server.registerTool('get_events', {
    description: 'List all events. Use active_only=true (default) for upcoming events, or false for all.',
    inputSchema: {
      active_only: z.boolean().default(true).describe('Only show upcoming non-archived events'),
    },
  }, async ({ active_only }) => {
    const events = active_only ? getActiveEvents() : getAllEvents();
    return {
      content: [textContent(events)],
    };
  });

  server.registerTool('query_items', {
    description: 'Query tracked items. Filter by event_id, status, or get stale/orphan items.',
    inputSchema: {
      event_id: z.number().optional().describe('Filter by event ID'),
      status: z.enum(['open', 'done', 'stale', 'all']).default('open').describe('Item status filter'),
      stale_days: z.number().optional().describe('If set, return items not mentioned in this many days'),
      orphans_only: z.boolean().default(false).describe('Only show items without an event'),
    },
  }, async ({ event_id, status, stale_days, orphans_only }) => {
    let items;
    if (orphans_only) {
      items = getOrphanItems();
    } else if (stale_days) {
      items = getStaleItems(stale_days);
    } else if (event_id) {
      items = status === 'all' ? getItemsForEvent(event_id) : getOpenItemsForEvent(event_id);
    } else {
      items = getAllOpenItems();
    }
    return {
      content: [textContent(items)],
    };
  });

  server.registerTool('query_audit_log', {
    description: 'Query the audit log of LLM/bot operations. Returns recent entries.',
    inputSchema: {
      hours: z.number().default(24).describe('How many hours back to look'),
      type: z.enum(['extraction', 'dedup', 'chat', 'outcome', 'attribution', 'title-gen', 'coding', 'feedback']).optional().describe('Filter by audit type'),
    },
  }, async ({ hours, type }) => {
    const entries = getRecentAudit(hours, type);
    return {
      content: [textContent(entries)],
    };
  });

  server.registerTool('get_stats', {
    description: 'Get aggregate statistics: LLM call counts, token usage, broken down by type and model.',
    inputSchema: {
      days: z.number().default(7).describe('How many days back to aggregate'),
    },
  }, async ({ days }) => {
    const stats = getAuditStats(days);
    return {
      content: [textContent(stats)],
    };
  });

  server.registerTool('query_logs', {
    description: 'Query operational log lines (info/warn/error). Use to investigate runtime behavior, errors, and operational flow.',
    inputSchema: {
      hours: z.number().default(24).describe('How many hours back to look'),
      tag: z.string().optional().describe('Filter by module tag (e.g. JobRunner, Chat, Tracker, Feedback)'),
      level: z.enum(['info', 'warn', 'error']).optional().describe('Filter by log level'),
      search: z.string().optional().describe('Search log messages (substring match)'),
      limit: z.number().default(100).describe('Max entries to return (max 500)'),
    },
  }, async ({ hours, tag, level, search, limit }) => {
    const entries = getRecentLogs({ hours, tag, level, search, limit });
    return {
      content: [textContent(entries)],
    };
  });

  return server;
}

/**
 * Mount MCP Streamable HTTP endpoint on an existing Express app.
 * Stateless mode — each request gets its own transport.
 */
export function mountMcp(app: Express): void {
  // Temporary lockdown until real auth lands: only direct loopback calls (the
  // in-container coding agent) may use /mcp. Anything proxied by nginx gets 404.
  app.all('/mcp', (req: Request, res: Response, next) => {
    if (isDirectLoopbackRequest(req)) return next();
    res.status(404).end();
  });

  app.post('/mcp', async (req: Request, res: Response) => {
    const mcpServer = createMcpServer();
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on('close', () => {
        transport.close();
        mcpServer.close();
      });
    } catch (error) {
      log.error('Error handling request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  // Reject unsupported methods
  app.get('/mcp', (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });

  app.delete('/mcp', (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null,
    });
  });

  log.info('Streamable HTTP endpoint mounted at /mcp');
}
