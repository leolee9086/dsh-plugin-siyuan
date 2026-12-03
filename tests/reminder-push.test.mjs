import test from 'node:test';
import assert from 'node:assert/strict';
import { KernelManager, managedTools } from '../lib/manager.js';
import { SiYuanConnection } from '../lib/connection.js';
import { createTools } from '../lib/host.js';
import { fixture, docId, blockId } from './fixture.mjs';
import { ReminderSources } from '../lib/rules.js';

function memoryDomain() {
  const tables = new Map();
  return { table(name) {
    if (!tables.has(name)) tables.set(name, new Map());
    const values = tables.get(name);
    return { get: key => structuredClone(values.get(key)), put: async (key, value) => values.set(key, structuredClone(value)), entries: () => values.entries() };
  }, async close() {} };
}
function createManager() {
  return new KernelManager(memoryDomain(), {
    async resolve() {}, async describe() { return { configured: false, writable: true }; }, async set() {}, async unset() {},
  }, (connection, name, args, exec) => createTools(connection).find(tool => tool.name === name).execute(args, exec));
}
const until = async condition => {
  const end = Date.now() + 5000;
  while (!condition() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition(), 'push lifecycle did not settle');
};
const snapshot = manager => manager.readReminderBlocks('local', undefined, new AbortController().signal);
const row = { id: blockId, root_id: docId, type: 'callout', subtype: 'DSH-REMINDER', markdown: '> [!DSH-REMINDER] rule' };

test('internal snapshots and shared WS work under tool denial while model invoke keeps endpoint authorization', async () => {
  const server = await fixture();
  const manager = createManager();
  const first = [], second = [];
  let connections = 0, sends = 0;
  server.ws.on('connection', socket => { connections++; socket.on('message', () => sends++); });
  try {
    await manager.initialize({ apiUrl: server.apiUrl, timeoutMs: 1000 });
    const template = new SiYuanConnection({}); managedTools(manager, createTools(template)); await template.dispose();
    server.data.reminderBlocks = [row];
    server.data.reminderMarkdown.set(row.id, row.markdown);
    const endpoints = [
      manager.endpoints('local', { query: '/api/query/sql', protocol: 'http' }).items[0],
      manager.endpoints('local', { query: '/api/sqlite/flushTransaction', protocol: 'http' }).items[0],
      manager.endpoints('local', { query: '/api/export/exportMdContent', protocol: 'http' }).items[0],
      manager.endpoints('local', { protocol: 'ws' }).items.find(item => item.path === '/ws'),
    ];
    const calls = [
      { channel: 'http', method: 'POST', path: '/api/query/sql', body: { stmt: 'SELECT * FROM blocks' } },
      { channel: 'http', method: 'POST', path: '/api/sqlite/flushTransaction', body: {} },
      { channel: 'http', method: 'POST', path: '/api/export/exportMdContent', body: { id: row.id } },
      { channel: 'ws', path: '/ws', messages: [] },
    ];
    assert.ok(endpoints.every(endpoint => endpoint.decision === 'ask-full-access'));
    assert.deepEqual(await snapshot(manager), [row]);
    // 工具调用没有审批答复时不得发送请求，内部快照不会替它授予权限。
    const requests = server.requests.length;
    for (const args of calls) await assert.rejects(manager.invoke('siyuan_rpc', { kernelId: 'local', ...args }), /未获批准/);
    assert.equal(server.requests.length, requests); assert.equal(connections, 0);
    for (const endpoint of endpoints) await manager.grant('local', endpoint.key, 'deny');
    const stopFirst = manager.watchKernels(event => first.push(event));
    const stopSecond = manager.watchKernels(event => second.push(event));
    await until(() => first.some(event => event.kind === 'ready') && second.some(event => event.kind === 'ready'));
    assert.equal(connections, 1); assert.equal(server.ws.clients.size, 1);
    assert.deepEqual(await snapshot(manager), [row]);
    const deniedRequests = server.requests.length;
    for (const args of calls) await assert.rejects(manager.invoke('siyuan_rpc', { kernelId: 'local', ...args }), /设为拒绝/);
    assert.equal(server.requests.length, deniedRequests); assert.equal(connections, 1);
    const socket = [...server.ws.clients][0];
    const message = value => socket.send(JSON.stringify(value));
    const changed = () => first.filter(event => event.kind === 'change');
    message({ cmd: 'statusbar', data: {} });
    message({ cmd: 'transactions', context: { rootIDs: [docId] }, data: [{ doOperations: [{ action: 'update', data: '<div>ordinary</div>' }] }] });
    await until(() => changed().length === 1);
    assert.deepEqual(changed()[0], { kernelId: 'local', kind: 'change', roots: [docId], operations: [{ action: 'update', data: '<div>ordinary</div>' }] });
    message({ cmd: 'transactions', context: { rootIDs: [docId] }, data: [{ doOperations: [{ action: 'insert', data: '<div data-subtype="DSH-REMINDER">rule</div>' }] }] });
    message({ cmd: 'transactions', data: [] });
    message({ cmd: 'syncMergeResult', data: {} });
    message({ cmd: 'moveDocs', data: {} });
    message({ cmd: 'mount', data: {} });
    await until(() => changed().length === 6);
    assert.ok(changed()[1].operations.some(operation => String(operation.data).includes('DSH-REMINDER')));
    assert.ok(changed().slice(2).every(event => event.roots === undefined));
    assert.equal(sends, 0, 'watch is receive-only');
    const firstCount = first.length;
    await stopFirst(); assert.equal(server.ws.clients.size, 1);
    socket.terminate();
    await until(() => connections === 2 && second.filter(event => event.kind === 'ready').length === 2);
    assert.equal(first.length, firstCount);
    await stopSecond();
    await until(() => server.ws.clients.size === 0);
    await manager.close();
    assert.equal(server.ws.clients.size, 0);
  } finally { await manager.close(); await server.close(); }
});

test('default ask permits internal WS and last consumer cancellation aborts reconnect backoff promptly', async () => {
  const server = await fixture();
  const manager = createManager();
  try {
    await manager.initialize({ apiUrl: server.apiUrl, timeoutMs: 1000 });
    const events = [];
    const stop = manager.watchKernels(event => events.push(event));
    await until(() => events.some(event => event.kind === 'ready'));
    [...server.ws.clients][0].terminate();
    await until(() => events.some(event => event.kind === 'offline' && event.message));
    const began = Date.now(); await stop();
    assert.ok(Date.now() - began < 500);
    assert.equal(server.ws.clients.size, 0);
  } finally { await manager.close(); await server.close(); }
});

test('internal snapshot flushes before a full or document-scoped read and rejects SQL-shaped roots', async () => {
  const server = await fixture();
  const manager = createManager();
  try {
    await manager.initialize({ apiUrl: server.apiUrl, timeoutMs: 1000 });
    server.data.reminderBlocks = [row, { ...row, id: docId, root_id: blockId }];
    server.data.reminderMarkdown.set(row.id, row.markdown); server.data.reminderMarkdown.set(docId, row.markdown);
    assert.equal((await snapshot(manager)).length, 2);
    assert.deepEqual(await manager.readReminderBlocks('local', [docId], new AbortController().signal), [row]);
    assert.deepEqual(server.requests.map(request => request.path), [
      '/api/sqlite/flushTransaction', '/api/query/sql', '/api/export/exportMdContent', '/api/export/exportMdContent',
      '/api/sqlite/flushTransaction', '/api/query/sql', '/api/export/exportMdContent',
    ]);
    const statements = server.requests.filter(request => request.path === '/api/query/sql').map(request => JSON.parse(request.bytes).stmt);
    assert.match(statements[0], /WHERE type='callout' AND subtype='DSH-REMINDER' ORDER BY id LIMIT -1$/);
    assert.ok(statements.every(stmt => !stmt.includes('markdown')), 'SQL discovers identity, not document content');
    assert.deepEqual(server.requests.filter(request => request.path === '/api/export/exportMdContent').map(request => JSON.parse(request.bytes)),
      [{ id: row.id, addTitle: false, yfm: false, refMode: 3 }, { id: docId, addTitle: false, yfm: false, refMode: 3 }, { id: row.id, addTitle: false, yfm: false, refMode: 3 }]);
    assert.match(statements[1], new RegExp(`AND root_id IN \\('${docId}'\\) ORDER BY id LIMIT -1$`));
    await assert.rejects(manager.readReminderBlocks('local', ["x') OR 1=1 --"], new AbortController().signal), /ID 无效/);
    assert.equal(server.requests.length, 7);
    server.data.flushResult = { code: -1, msg: 'index failed', data: null };
    await assert.rejects(snapshot(manager), /index failed/);
    assert.equal(server.requests.at(-1).path, '/api/sqlite/flushTransaction');
    assert.equal(server.requests.length, 8, 'failed barrier must not query stale blocks');
  } finally { await manager.close(); await server.close(); }
});

test('native standard Markdown supplies content and preserves authored IAL-shaped literals', async () => {
  const server = await fixture();
  const manager = createManager();
  const body = ['```dsh-rule', 'template: "{: id=example} 保留"', '```', '', '`{: id="inline"}`'].join('\n');
  const markdown = '> [!DSH-REMINDER] 标准正文\n>\n' + body.split('\n').map(line => '> ' + line).join('\n');
  try {
    await manager.initialize({ apiUrl: server.apiUrl, timeoutMs: 1000 });
    server.data.reminderBlocks = [{ ...row, markdown: 'SQL markdown must not be used {: id="structural"}' }];
    server.data.reminderMarkdown.set(row.id, markdown);
    const blocks = await snapshot(manager);
    assert.equal(blocks[0].markdown, markdown);
    assert.deepEqual(ReminderSources.documents(blocks), [{ id: row.id, rootId: row.root_id, title: '标准正文', text: body }]);
  } finally { await manager.close(); await server.close(); }
});

test('invalid standard Markdown response fails instead of falling back to SQL content', async () => {
  const server = await fixture();
  const manager = createManager();
  try {
    await manager.initialize({ apiUrl: server.apiUrl, timeoutMs: 1000 });
    server.data.reminderBlocks = [row]; server.data.reminderMarkdown.set(row.id, { markdown: row.markdown });
    await assert.rejects(snapshot(manager), /标准 Markdown 响应缺少正文/);
  } finally { await manager.close(); await server.close(); }
});

for (const interruption of ['abort', 'revision']) {
  test(`standard Markdown read stops after ${interruption} without exporting the next block`, async () => {
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const server = await fixture({ beforeMarkdown: async () => { entered(); await gate; } });
    const manager = createManager(), controller = new AbortController();
    try {
      await manager.initialize({ apiUrl: server.apiUrl, timeoutMs: 1000 });
      server.data.reminderBlocks = [row, { ...row, id: docId }];
      server.data.reminderMarkdown.set(row.id, row.markdown); server.data.reminderMarkdown.set(docId, row.markdown);
      const pending = manager.readReminderBlocks('local', undefined, controller.signal);
      const rejected = assert.rejects(pending, interruption === 'abort' ? /abort|取消/i : /配置已变化/);
      await started;
      if (interruption === 'abort') controller.abort(); else await manager.select(null);
      release(); await rejected;
      assert.equal(server.requests.filter(request => request.path === '/api/export/exportMdContent').length, 1);
    } finally { release(); await manager.close(); await server.close(); }
  });
}

for (const interruption of ['abort', 'revision']) {
  test(`internal snapshot stops after ${interruption} during the transaction barrier`, async () => {
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const server = await fixture({ beforeFlush: async () => { entered(); await gate; } });
    const manager = createManager();
    const controller = new AbortController();
    try {
      await manager.initialize({ apiUrl: server.apiUrl, timeoutMs: 1000 });
      const pending = manager.readReminderBlocks('local', undefined, controller.signal);
      const rejected = assert.rejects(pending, interruption === 'abort' ? /abort|取消/i : /配置已变化/);
      await started;
      if (interruption === 'abort') controller.abort();
      else await manager.select(null);
      release(); await rejected;
      assert.deepEqual(server.requests.map(request => request.path), ['/api/sqlite/flushTransaction']);
    } finally { release(); await manager.close(); await server.close(); }
  });
}
