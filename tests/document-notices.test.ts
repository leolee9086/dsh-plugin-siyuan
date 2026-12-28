import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { attachDocumentNotices, type ContextNotices, type NoticeControls } from '../lib/document-notices.js';
import { KernelPushHub } from '../lib/push.js';

const DOC_A = '20261228000000-aaaaaaa';
const DOC_B = '20261228000000-bbbbbbb';
const DOC_C = '20261228000000-ccccccc';
const DOC_D = '20261228000000-ddddddd';
const DOC_E = '20261228000000-eeeeeee';
const DOC_F = '20261228000000-fffffff';
const DOC_G = '20261228000000-ggggggg';
const DOC_H = '20261228000000-hhhhhhh';

interface TestSession { id: string; seq: number; header: { origin?: string } }
type Source = Parameters<ContextNotices['register']>[1];
type Request = Parameters<Source>[0];
type Registration = Parameters<ContextNotices['register']>[2];

function noticeService() {
  let source: Source | undefined;
  let unregistered = 0;
  const registrations: { name: string; registrant: Registration }[] = [];
  const service: ContextNotices = {
    register(name, registered, registrant) {
      registrations.push({ name, registrant });
      source = registered;
      return () => {
        unregistered++;
        if (source === registered) source = undefined;
      };
    },
  };
  return {
    service,
    registrations,
    collect(request: Request) {
      if (!source) throw new Error('notice source not registered');
      return source(request);
    },
    isRegistered: () => source !== undefined,
    unregistered: () => unregistered,
  };
}

function clock(start = 0) {
  let value = start;
  return { now: () => value, at(time: number) { value = time; } };
}

interface PortOptions {
  sessions?: TestSession[];
  kernels?: Record<string, string | undefined>;
  controls?: () => NoticeControls | undefined;
}

function noticePorts(options: PortOptions = {}) {
  const sessions = options.sessions ?? [];
  const kernels = options.kernels ?? {};
  const watches: { listener: (kernelId: string, ids: readonly string[]) => void; stopped: boolean }[] = [];
  return {
    sessions,
    kernels,
    watches,
    ports: {
      list: () => sessions,
      get: (id: string) => sessions.find(session => session.id === id),
      kernel: (id: string) => kernels[id],
      controls: options.controls,
      watch: (listener: (kernelId: string, ids: readonly string[]) => void) => {
        const watch = { listener, stopped: false };
        watches.push(watch);
        return async () => { watch.stopped = true; };
      },
    },
    emit(kernelId: string, ids: readonly string[]) {
      for (const watch of watches) if (!watch.stopped) watch.listener(kernelId, ids);
    },
  };
}

function pushPort() {
  const opened: string[] = [];
  let receive: ((value: unknown) => void) | undefined;
  let disposed = 0;
  const port = {
    kernels: () => ['local'],
    open: async (kernelId: string, signal: AbortSignal, onMessage: (value: unknown) => void) => {
      opened.push(kernelId);
      receive = onMessage;
      let end: () => void = () => {};
      const ended = new Promise<void>(resolve => { end = () => resolve(); });
      if (signal.aborted) end();
      else signal.addEventListener('abort', () => end(), { once: true });
      return { ended, dispose: async () => { disposed++; end(); } };
    },
    error: (error: unknown) => error instanceof Error ? error.message : String(error),
    pause: () => undefined,
  };
  return {
    port,
    opened,
    disposed: () => disposed,
    emit(value: unknown) { receive?.(value); },
  };
}

async function until(condition: () => boolean, message: string) {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message);
    await delay(5);
  }
}

test('文档变动订阅投影内核广播，并与规则失效订阅共用只读连接', async () => {
  const fake = pushPort();
  const hub = new KernelPushHub(fake.port);
  const changes: string[][] = [];
  const pushes: string[] = [];
  const stopPush = hub.watch(event => { pushes.push(event.kind); });
  const stopDocs = hub.watchDocuments((_kernelId, ids) => { changes.push([...ids]); });
  try {
    await until(() => fake.opened.length === 1, 'push connection did not open');
    assert.deepEqual(fake.opened, ['local']);
    assert.deepEqual(pushes, ['ready']);
    fake.emit({ cmd: 'statusbar', data: {} });
    assert.deepEqual(changes, []);
    assert.deepEqual(pushes, ['ready']);
    fake.emit({ cmd: 'savedoc', data: { rootID: DOC_A } });
    assert.deepEqual(changes, [[DOC_A]]);
    assert.deepEqual(pushes, ['ready']);
    fake.emit({ cmd: 'transactions', data: [] });
    assert.deepEqual(changes, [[DOC_A]]);
    assert.deepEqual(pushes, ['ready', 'change']);
    fake.emit({ cmd: 'transactions', context: { rootIDs: [DOC_A, DOC_B] }, data: [{ doOperations: [{ action: 'update', data: '<div>正文</div>' }] }] });
    assert.deepEqual(changes.at(-1), [DOC_A, DOC_B]);
    assert.deepEqual(pushes, ['ready', 'change', 'change']);
    fake.emit({ cmd: 'transactions', data: [{ doOperations: [{ action: 'update', data: '...' }] }] });
    assert.deepEqual(changes.at(-1), []);
    fake.emit({ cmd: 'transactions', data: [{ doOperations: [] }] });
    assert.equal(changes.length, 3);
    await delay(30);
    assert.equal(fake.opened.length, 1);
  } finally {
    await stopDocs();
    await stopPush();
    await hub.close();
  }
});

test('文档变动订阅覆盖文件树、导入与同步事件，并过滤无效范围', async () => {
  const fake = pushPort();
  const hub = new KernelPushHub(fake.port);
  const changes: string[][] = [];
  const stop = hub.watchDocuments((_kernelId, ids) => { changes.push([...ids]); });
  try {
    await until(() => fake.opened.length === 1, 'document watch did not open connection');
    const record = (message: unknown) => {
      const before = changes.length;
      fake.emit(message);
      assert.equal(changes.length, before + 1);
      return changes.at(-1);
    };
    assert.deepEqual(record({ cmd: 'create', data: { path: `/box/${DOC_A}.sy` } }), [DOC_A]);
    assert.deepEqual(record({ cmd: 'createdailynote', data: { path: `/daily/${DOC_B}.sy` } }), [DOC_B]);
    assert.deepEqual(record({ cmd: 'heading2doc', data: { srcRootBlockID: DOC_C, path: `/box/${DOC_D}.sy` } }), [DOC_C, DOC_D]);
    assert.deepEqual(record({ cmd: 'li2doc', data: { srcRootBlockID: DOC_E, path: `/box/${DOC_F}.sy` } }), [DOC_E, DOC_F]);
    assert.deepEqual(record({ cmd: 'rename', data: { id: DOC_A } }), [DOC_A]);
    assert.deepEqual(record({ cmd: 'rename', data: { path: `/box/${DOC_B}.sy` } }), [DOC_B]);
    assert.deepEqual(record({ cmd: 'removeDoc', data: { ids: [DOC_A, DOC_B] } }), [DOC_A, DOC_B]);
    assert.deepEqual(record({ cmd: 'moveDoc', data: { newPath: `/box/${DOC_C}.sy` } }), [DOC_C]);
    assert.deepEqual(record({ cmd: 'moveDocs', data: { moves: [{ newPath: `/box/${DOC_D}.sy` }, { fromPath: `/box/${DOC_E}.sy` }] } }), [DOC_D, DOC_E]);
    assert.deepEqual(record({ cmd: 'docsImported', data: { rootIDs: [DOC_F] } }), [DOC_F]);
    assert.deepEqual(record({ cmd: 'syncMergeResult', data: { upsertRootIDs: [DOC_G], removeRootIDs: [DOC_H] } }), [DOC_G, DOC_H]);
    assert.deepEqual(record({ cmd: 'savedoc', data: { rootID: 'not-a-document' } }), []);
    const before = changes.length;
    fake.emit({ cmd: 'syncMergeResult', data: {} });
    fake.emit({ cmd: 'syncMergeResult', data: { upsertRootIDs: ['bad'], removeRootIDs: [] } });
    assert.equal(changes.length, before);
  } finally {
    await stop();
    await hub.close();
  }
});

test('文档变动按静默窗口合并，投递后冷却并登记到通知通道', async () => {
  const time = clock(1_000);
  const session: TestSession = { id: 's1', seq: 3, header: {} };
  const p = noticePorts({ sessions: [session], kernels: { s1: 'local' } });
  const service = noticeService();
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  assert.deepEqual(service.registrations, [{ name: '思源文档变动', registrant: { plugin: 'dsh-plugin-siyuan', registration: 'document-changes' } }]);
  p.emit('local', [DOC_A]);
  time.at(5_999);
  assert.equal(service.collect({ agentId: 's1', sinceSeq: -1 }), undefined);
  time.at(6_000);
  const first = service.collect({ agentId: 's1', sinceSeq: -1 });
  assert.deepEqual(first, [{ id: 'documents-changed', text: `思源笔记：文档 ${DOC_A} 发生了变化。`, summary: '思源文档有变动', sourceSeqs: [3], oncePerSurface: false }]);
  time.at(7_000);
  p.emit('local', [DOC_A]);
  time.at(12_000);
  assert.equal(service.collect({ agentId: 's1', sinceSeq: -1 }), undefined);
  time.at(126_000);
  const second = service.collect({ agentId: 's1', sinceSeq: -1 });
  assert.deepEqual(second, [{ id: 'documents-changed', text: `思源笔记：文档 ${DOC_A} 发生了变化。`, summary: '思源文档有变动', sourceSeqs: [3], oncePerSurface: false }]);
  await stop();
  assert.equal(service.isRegistered(), false);
});

test('一次批次只保留最近三篇文档，其余以泛化提示合并', async () => {
  const time = clock(0);
  const session: TestSession = { id: 's1', seq: 0, header: {} };
  const p = noticePorts({ sessions: [session], kernels: { s1: 'local' } });
  const service = noticeService();
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  for (const [index, id] of [DOC_A, DOC_B, DOC_C, DOC_D, DOC_E].entries()) {
    session.seq = index + 1;
    p.emit('local', [id]);
  }
  time.at(5_000);
  const notices = service.collect({ agentId: 's1', sinceSeq: -1 });
  assert.equal(notices?.length, 1);
  assert.equal(notices?.[0]?.text, `思源笔记：文档 ${DOC_C}、${DOC_D}、${DOC_E} 等发生了变化。`);
  assert.deepEqual(notices?.[0]?.sourceSeqs, [3, 4, 5, 2]);
  await stop();
});

test('通知只使用边界之后的事件，无法定位时发送泛化提醒', async () => {
  const time = clock(0);
  const session: TestSession = { id: 's1', seq: 5, header: {} };
  const p = noticePorts({ sessions: [session], kernels: { s1: 'local' } });
  const service = noticeService();
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  p.emit('local', [DOC_A]);
  time.at(5_000);
  assert.equal(service.collect({ agentId: 's1', sinceSeq: 5 }), undefined);
  session.seq = 6;
  time.at(6_000);
  p.emit('local', []);
  time.at(11_000);
  const notices = service.collect({ agentId: 's1', sinceSeq: 5 });
  assert.deepEqual(notices, [{ id: 'documents-changed', text: '思源笔记中有文档发生了变化。', summary: '思源文档有变动', sourceSeqs: [6], oncePerSurface: false }]);
  await stop();
});

test('控制世代变化会丢弃旧批次，并校验通知通道来源标识', async () => {
  const time = clock(0);
  const session: TestSession = { id: 's1', seq: 1, header: {} };
  const calls: [string, string, string][] = [];
  let epoch = 'e1';
  const controls: NoticeControls = {
    epoch: (sessionId, sourceId, ruleId) => { calls.push([sessionId, sourceId, ruleId]); return epoch; },
  };
  const p = noticePorts({ sessions: [session], kernels: { s1: 'local' }, controls: () => controls });
  const service = noticeService();
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  p.emit('local', [DOC_A]);
  assert.deepEqual(calls, [['s1', 'contextNotices:思源文档变动', 'notify']]);
  epoch = 'e2';
  time.at(5_000);
  assert.equal(service.collect({ agentId: 's1', sinceSeq: -1, controlEpoch: 'e2' }), undefined);
  time.at(6_000);
  p.emit('local', [DOC_B]);
  time.at(11_000);
  const notices = service.collect({ agentId: 's1', sinceSeq: -1, controlEpoch: 'e2' });
  assert.equal(notices?.[0]?.text, `思源笔记：文档 ${DOC_B} 发生了变化。`);
  await stop();
});

test('只向目标核心匹配的活跃会话提醒，跳过子代理', async () => {
  const time = clock(0);
  const sessions: TestSession[] = [
    { id: 's1', seq: 1, header: {} },
    { id: 's2', seq: 2, header: {} },
    { id: 'sub', seq: 3, header: { origin: 'subagent' } },
  ];
  const p = noticePorts({ sessions, kernels: { s1: 'local', s2: 'remote', sub: 'local' } });
  const service = noticeService();
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  p.emit('local', [DOC_A]);
  p.emit('remote', [DOC_B]);
  time.at(5_000);
  assert.equal(service.collect({ agentId: 'sub', sinceSeq: -1 }), undefined);
  assert.equal(service.collect({ agentId: 's1', sinceSeq: -1 })?.[0]?.text, `思源笔记：文档 ${DOC_A} 发生了变化。`);
  assert.equal(service.collect({ agentId: 's2', sinceSeq: -1 })?.[0]?.text, `思源笔记：文档 ${DOC_B} 发生了变化。`);
  await stop();
});

test('会话切换目标核心后丢弃旧核心的待发提醒', async () => {
  const time = clock(0);
  const session: TestSession = { id: 's1', seq: 1, header: {} };
  const p = noticePorts({ sessions: [session], kernels: { s1: 'local' } });
  const service = noticeService();
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  p.emit('local', [DOC_A]);
  p.kernels.s1 = 'remote';
  time.at(5_000);
  assert.equal(service.collect({ agentId: 's1', sinceSeq: -1 }), undefined);
  await stop();
});

test('持续变化时最长等待三十秒后仍会合并投递', async () => {
  const time = clock(0);
  const session: TestSession = { id: 's1', seq: 1, header: {} };
  const p = noticePorts({ sessions: [session], kernels: { s1: 'local' } });
  const service = noticeService();
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  p.emit('local', [DOC_A]);
  for (let at = 4_000; at <= 28_000; at += 4_000) {
    time.at(at);
    p.emit('local', [DOC_A]);
  }
  time.at(30_000);
  const notices = service.collect({ agentId: 's1', sinceSeq: -1 });
  assert.equal(notices?.[0]?.text, `思源笔记：文档 ${DOC_A} 发生了变化。`);
  await stop();
});

test('卸载时注销通知源并停止文档订阅，订阅失败不遗留注册', async () => {
  const time = clock(0);
  const service = noticeService();
  const p = noticePorts({ sessions: [{ id: 's1', seq: 1, header: {} }], kernels: { s1: 'local' } });
  const stop = attachDocumentNotices(service.service, p.ports, time.now);
  assert.equal(service.isRegistered(), true);
  assert.equal(p.watches.length, 1);
  await stop();
  assert.equal(service.isRegistered(), false);
  assert.equal(service.unregistered(), 1);
  assert.equal(p.watches[0]?.stopped, true);
  const failing = { ...p.ports, watch: () => { throw new Error('订阅失败'); } };
  assert.throws(() => attachDocumentNotices(service.service, failing, time.now), /订阅失败/);
  assert.equal(service.isRegistered(), false);
});
