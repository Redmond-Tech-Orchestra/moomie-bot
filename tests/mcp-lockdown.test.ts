import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { mountMcp } from '../src/features/admin/mcp-server.js';

const listTools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

function post(port: number, extraHeaders: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...extraHeaders },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end(listTools);
  });
}

test('/mcp rejects proxied requests and serves direct loopback calls', async () => {
  const app = express();
  app.use(express.json());
  mountMcp(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    assert.equal((await post(port, { Host: 'localhost', 'X-Forwarded-For': '203.0.113.7' })).status, 404);
    assert.equal((await post(port, { Host: 'localhost', 'X-Real-IP': '203.0.113.7' })).status, 404);
    assert.equal((await post(port, { Host: 'moomie.redmondtechorchestra.org' })).status, 404);

    const local = await post(port, { Host: 'localhost:3000' });
    assert.equal(local.status, 200);
    assert.match(local.body, /query_logs/);
  } finally {
    server.close();
  }
});
