import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TimeToPostApi, type ApiResult } from '../src/api.js';
import { orgLine } from '../src/org.js';
import { createServer, ORG_INSTRUCTION } from '../src/server.js';
import { TOOL_NAMES } from '../src/tools.js';

const json = (rel: string) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const pkg = json('../../package.json');

const ORG = { id: 'org_1', name: 'Personal' };
let me: ApiResult = { ok: true, status: 200, data: { org: ORG } };
const calls: string[] = [];
const postBodies: { path: string; body: any }[] = [];
const answer = async (method: string, path: string): Promise<ApiResult> => {
  calls.push(`${method} ${path}`);
  if (path === '/api/auth/me') return me;
  return { ok: true, status: 200, data: { success: true } };
};
const api = {
  withOrganization: () => api,
  get: (p: string) => answer('GET', p),
  post: (p: string, body: unknown) => { postBodies.push({ path: p, body }); return answer('POST', p); },
  put: (p: string) => answer('PUT', p),
  patch: (p: string) => answer('PATCH', p),
  delete: (p: string) => answer('DELETE', p),
  requestWithMcpHeader: (m: string, p: string, body: unknown) => {
    if (m === 'POST') postBodies.push({ path: p, body });
    return answer(m, p);
  },
} as unknown as TimeToPostApi;

const client = new Client({ name: 'unit', version: '1' });
before(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(api).connect(a);
  await client.connect(b);
});

describe('write organization binding', () => {
  for (const scenario of ['lookup unavailable', 'explicit organization mismatch']) {
    it(`sends no action when ${scenario}`, async () => {
      const originalFetch = globalThis.fetch;
      const methods: string[] = [];
      globalThis.fetch = async (_input, init = {}) => {
        methods.push(init.method ?? 'GET');
        return scenario === 'lookup unavailable'
          ? new Response('{}', { status: 503 })
          : new Response(JSON.stringify({ org: { id: 'different-org', name: 'Different' } }));
      };
      const scopedClient = new Client({ name: 'org-failure', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      try {
        await createServer(new TimeToPostApi('https://api.example.test', 'fixture', scenario.includes('mismatch') ? 'requested-org' : undefined)).connect(a);
        await scopedClient.connect(b);
        const result = await scopedClient.callTool({ name: 'publish_post', arguments: { id: 'existing-draft' } });
        assert.equal(result.isError, true);
        assert.deepEqual(methods, ['GET']);
        assert.match(JSON.stringify(result.content), /No action was sent/);
      } finally {
        await scopedClient.close();
        globalThis.fetch = originalFetch;
      }
    });
  }

  it('keeps concurrent tool calls bound to their own preflight organization', async () => {
    const originalFetch = globalThis.fetch;
    let lookups = 0;
    const writes: string[] = [];
    let release!: () => void;
    const bothWriting = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = async (input, init = {}) => {
      if (new URL(String(input)).pathname === '/api/auth/me') {
        const id = `org_${++lookups}`;
        return new Response(JSON.stringify({ org: { id, name: id } }));
      }
      const org = new Headers(init.headers).get('x-ttp-org');
      writes.push(org ?? 'unbound');
      if (writes.length === 2) release();
      await bothWriting;
      return new Response(JSON.stringify({ scopedOrg: org }));
    };
    const scopedClient = new Client({ name: 'org-concurrency', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await createServer(new TimeToPostApi('https://api.example.test', 'fixture')).connect(a);
      await scopedClient.connect(b);
      const results = await Promise.all(['one', 'two'].map(id => scopedClient.callTool({ name: 'publish_post', arguments: { id } })));
      assert.deepEqual(writes.sort(), ['org_1', 'org_2']);
      for (const result of results) {
        const content = result.content as { text: string }[];
        const org = JSON.parse(content[0].text).scopedOrg;
        assert.equal(content.at(-1)?.text, `Organization: "${org}" (id ${org})`);
      }
    } finally {
      await scopedClient.close();
      globalThis.fetch = originalFetch;
    }
  });

  it('pins the write and its reported organization before the dashboard switches', async () => {
    const originalFetch = globalThis.fetch;
    let activeOrg = 'personal';
    const requests: { method: string; org: string | null; path: string }[] = [];
    globalThis.fetch = async (input, init = {}) => {
      const path = new URL(String(input)).pathname;
      const org = new Headers(init.headers).get('x-ttp-org');
      const method = init.method ?? 'GET';
      requests.push({ method, org, path });
      if (path === '/api/auth/me') {
        return new Response(JSON.stringify({ org: { id: org ?? activeOrg, name: org ?? activeOrg } }));
      }
      activeOrg = 'client-workspace';
      return new Response(JSON.stringify({ success: true }));
    };
    const scopedClient = new Client({ name: 'org-race', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await createServer(new TimeToPostApi('https://api.example.test', 'fixture')).connect(a);
      await scopedClient.connect(b);
      const result = await scopedClient.callTool({ name: 'publish_post', arguments: { id: 'existing-draft' } });
      assert.notEqual(result.isError, true);
      assert.equal(requests[0].path, '/api/auth/me');
      assert.equal(requests.find(r => r.method === 'POST')?.org, 'personal');
      assert.match(JSON.stringify(result.content), /Organization:.*personal/);
      assert.doesNotMatch(JSON.stringify(result.content), /client-workspace/);
    } finally {
      await scopedClient.close();
      globalThis.fetch = originalFetch;
    }
  });
});
after(() => client.close());

const texts = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  return (r.content as { text: string }[]).map((c) => c.text);
};

describe('registration', () => {
  it('registers every tool in TOOL_NAMES once, and the README states that count', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    assert.ok(readme.includes(`registers ${tools.length} of them`), `README count is not ${tools.length}; run npm run status:sync in frontend/`);
  });
});

describe('versions', () => {
  it('server, server.json and lockfile match package.json', () => {
    assert.equal(client.getServerVersion()?.version, pkg.version);
    const server = json('../../server.json');
    assert.equal(server.version, pkg.version);
    assert.equal(server.packages[0].version, pkg.version);
    assert.equal(json('../../package-lock.json').version, pkg.version);
  });
});

describe('X reply draft input', () => {
  it('passes the parent and explicit account to the API without scheduling', async () => {
    postBodies.length = 0;
    const result = await client.callTool({ name: 'schedule_post', arguments: {
      content: 'A reviewed reply', platforms: ['twitter'], accountIds: ['personal-x'],
      platformData: { twitter: { replyToTweetId: '2129939407440605489' } },
    } });
    assert.ok(!result.isError);
    const sent = postBodies.find(call => call.path === '/api/posts');
    assert.deepEqual(sent?.body.platformData, { twitter: { replyToTweetId: '2129939407440605489' } });
    assert.deepEqual(sent?.body.accountIds, ['personal-x']);
    assert.equal(sent?.body.scheduledAt, undefined);
  });

  it('rejects a URL instead of a numeric parent before calling the API', async () => {
    postBodies.length = 0;
    const result = await client.callTool({ name: 'schedule_post', arguments: {
      content: 'A reviewed reply', platforms: ['twitter'], accountIds: ['personal-x'],
      platformData: { twitter: { replyToTweetId: 'https://x.com/i/status/123' } },
    } });
    assert.equal(result.isError, true);
    assert.equal(postBodies.length, 0);
  });
});

describe('organization', () => {
  it('instructions ask for whoami before the first write', () => {
    assert.ok(client.getInstructions()?.startsWith(ORG_INSTRUCTION));
    assert.match(ORG_INSTRUCTION, /whoami/);
  });

  for (const [name, args] of [
    ['publish_post', { id: 'p1' }],
    ['cancel_post', { id: 'p1' }],
    ['approve_draft', { draft_id: 'd1' }],
    ['update_post', { postId: 'p1', scheduledAt: '2030-01-01T09:00:00Z' }],
    ['schedule_post', { content: 'x', platforms: ['twitter'] }],
  ] as const) {
    it(`${name} names the organization`, async () => {
      const out = await texts(name, args);
      assert.equal(out.at(-1), 'Organization: "Personal" (id org_1)', out.join('\n'));
    });
  }

  it('read tools add no line and make no extra lookup', async () => {
    calls.length = 0;
    const out = await texts('list_posts', {});
    assert.equal(out.length, 1);
    assert.ok(!calls.some((c) => c.includes('/api/auth/me')));
  });

  it('says so when the organization cannot be read', async () => {
    me = { ok: false, status: 429, data: null };
    assert.match(await orgLine(api), /could not be confirmed/);
    me = { ok: true, status: 200, data: { org: ORG } };
    const hung = { get: () => new Promise(() => {}) } as unknown as TimeToPostApi;
    assert.match(await orgLine(hung, 20), /could not be confirmed/);
  });
});
