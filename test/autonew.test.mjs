import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

let counter, guard, history, policy;
try {
  counter = await import('../src/counter.hooks.mjs');
  guard = await import('../src/guard.middleware.mjs');
  history = await import('../src/history.mjs');
  policy = await import('../src/policy.mjs');
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}

const options = { enabled: true, providers: ['chat'], roundLimit: 90, keepRecent: 4, guardToken: randomBytes(32).toString('hex') };
const context = (session = 'session-A') => ({ agent: 'codex', protocol: 'responses', model: 'chat/test-model', session, options });
function inputFor(rounds) {
  const input = [{ role: 'developer', content: '只改 /example/project/main.py；阈值 90；中文回复。' }, { role: 'user', content: '修复任务，完成后测试。' }];
  for (let i = 0; i < rounds; i++) {
    input.push({ type: 'function_call', id: `fc_${i}`, call_id: `call_${i}`, name: 'exec', arguments: JSON.stringify({ step: i }) });
    input.push({ type: 'function_call_output', call_id: `call_${i}`, output: `步骤 ${i} 完成` });
  }
  return input;
}
const bodyFor = (rounds = 0) => ({ model: 'chat/test-model', input: inputFor(rounds), prompt_cache_key: 'original-session', client_metadata: { 'x-codex-window-id': 'window-A', 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'original-session', request_kind: 'regular' }) }, tools: [{ type: 'function', name: 'exec', parameters: { type: 'object' } }], instructions: 'Do the authorized task.', stream: true });
async function stateFile() { return join(await mkdtemp(join(tmpdir(), 'chat-autonew-test-')), 'state.json'); }

test('计数 hook 和拒绝中间件均存在', () => {
  assert.equal(typeof counter?.reserve, 'function');
  assert.equal(typeof guard?.onRequest, 'function');
});

test('默认保护 chat、xingchiapi、omni-gpt，三个供应商缺少 hook 时均拒绝', () => {
  const defaults = policy.optionsOf();
  assert.deepEqual(defaults.providers, ['chat', 'xingchiapi', 'omni-gpt']);
  for (const provider of defaults.providers) {
    const body = { ...bodyFor(), model: `${provider}/test-model` };
    const rejected = [];
    const ctx = { ...context(), model: body.model, options: { ...options, providers: undefined },
      reject: (...args) => rejected.push(args) };
    assert.ok(policy.matches(body, ctx, defaults));
    guard.onRequest(body, ctx);
    assert.equal(rejected[0]?.[0], 503, provider);
    assert.equal(policy.matches(body, { ...ctx, protocol: 'chat' }, defaults), false);
  }
});

test('同一客户端线程交错使用三个供应商时各自计数，第 91 次独立切换', async () => {
  const path = await stateFile();
  const providers = ['chat', 'xingchiapi', 'omni-gpt'];
  const firstIds = new Map(), nextIds = new Map();
  for (let round = 1; round <= 91; round++) {
    for (const provider of providers) {
      const body = { ...bodyFor(), model: `${provider}/test-model` };
      const ctx = { ...context(), model: body.model, options: { ...options, providers } };
      const plan = await counter.reserve(body, ctx, path);
      if (round === 1) firstIds.set(provider, plan.upstreamId);
      assert.equal(plan.rounds, round <= 90 ? round : 1, `${provider} 第 ${round} 次`);
      assert.equal(plan.generation, round <= 90 ? 0 : 1);
      if (round <= 90) assert.equal(plan.upstreamId, firstIds.get(provider));
      else {
        assert.notEqual(plan.upstreamId, firstIds.get(provider));
        nextIds.set(provider, plan.upstreamId);
      }
    }
  }
  assert.equal(new Set([...firstIds.values(), ...nextIds.values()]).size, 6);
  const state = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(Object.keys(state.sessions).length, 3);
});

test('首次接管隔离旧供应商身份，第 91 次换窗口并无损携带历史', async () => {
  const path = await stateFile();
  const first = await counter.reserve(bodyFor(), context(), path);
  assert.notEqual(first.upstreamId, 'original-session');
  let at90;
  for (let i = 1; i < 90; i++) at90 = await counter.reserve(bodyFor(i), context(), path);
  assert.equal(at90.rounds, 90);
  assert.equal(at90.generation, 0);
  assert.equal(at90.upstreamId, first.upstreamId);
  const next = bodyFor(90);
  const at91 = await counter.reserve(next, context(), path);
  assert.equal(at91.rounds, 1);
  assert.equal(at91.generation, 1);
  const rewritten = at91.request;
  assert.notEqual(rewritten.prompt_cache_key, next.prompt_cache_key);
  assert.equal(rewritten.prompt_cache_key, at91.upstreamId);
  assert.equal(JSON.parse(rewritten.client_metadata['x-codex-turn-metadata']).thread_id, at91.upstreamId);
  assert.equal(rewritten.client_metadata['x-codex-window-id'], at91.upstreamId);
  assert.equal(rewritten.input[0].role, 'developer');
  const archive = history.readArchive(rewritten.input.find(history.isArchive));
  assert.deepEqual([...archive.records, ...rewritten.input.filter(item => item.role !== 'developer' && !history.isArchive(item))], next.input.filter(item => item.role !== 'developer'));
  assert.deepEqual(rewritten.tools, next.tools);
  assert.equal(rewritten.instructions, next.instructions);
});

test('第 91 次新对话从已写入并读回的 Markdown 交接文档继续', async () => {
  const path = await stateFile();
  let previous;
  for (let i = 0; i < 90; i++) previous = await counter.reserve(bodyFor(i), context(), path);
  const original = bodyFor(90);
  original.input.push({ role: 'user', content: '继续修复 /example/project/main.py；保留阈值 90；不要重跑已完成步骤。' });
  const plan = await counter.reserve(original, context(), path);
  assert.equal(typeof plan.handoffFile, 'string');
  assert.ok(isAbsolute(plan.handoffFile));
  assert.equal(dirname(plan.handoffFile), join(dirname(path), 'handoffs'));
  const document = await readFile(plan.handoffFile, 'utf8');
  assert.match(document, /^# 任务交接文档\n/);
  assert.ok(document.includes('继续修复 /example/project/main.py；保留阈值 90'));
  assert.ok(document.includes('步骤 0 完成'));
  assert.ok(document.includes(plan.upstreamId));
  assert.notEqual(plan.upstreamId, previous.upstreamId);
  const archive = plan.request.input.find(history.isArchive);
  assert.ok(archive.content.some(part => part.text?.includes(plan.handoffFile) && part.text.includes('从交接文档继续')));
  const { readHandoff } = await import('../src/handoff.mjs');
  const loaded = await readHandoff(plan.handoffFile);
  assert.deepEqual(loaded, history.archiveHistory(original.input, plan.cut));
  const state = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(Object.values(state.sessions)[0].handoffFile, plan.handoffFile);
});

test('交接文档写入失败时保持第 90 次的旧会话和计数，恢复后才切换', async () => {
  const path = await stateFile();
  let previous;
  for (let i = 0; i < 90; i++) previous = await counter.reserve(bodyFor(i), context(), path);
  const before = await readFile(path, 'utf8');
  const directory = join(dirname(path), 'handoffs');
  // The old implementation has no handoff directory; use a file to reproduce
  // the same filesystem denial independently of implementation details.
  try { await rename(directory, `${directory}-saved`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(directory, 'blocked');
  await assert.rejects(counter.reserve(bodyFor(90), context(), path), /EEXIST|ENOTDIR/);
  assert.equal(await readFile(path, 'utf8'), before);
  await unlink(directory);
  try { await rename(`${directory}-saved`, directory); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const resumed = await counter.reserve(bodyFor(90), context(), path);
  assert.equal(resumed.rounds, 1);
  assert.equal(resumed.generation, 1);
  assert.notEqual(resumed.upstreamId, previous.upstreamId);
  assert.ok((await readFile(resumed.handoffFile, 'utf8')).includes(resumed.upstreamId));
});

test('首次接管短历史也先生成文档，原始角色、当前输入和工具定义保持可用', async () => {
  const path = await stateFile();
  const original = bodyFor();
  const plan = await counter.reserve(original, context(), path);
  assert.equal(typeof plan.handoffFile, 'string');
  assert.ok((await readFile(plan.handoffFile, 'utf8')).includes('修复任务，完成后测试。'));
  assert.deepEqual(plan.request.input.filter(item => !history.isArchive(item)), original.input);
  assert.equal(plan.request.input[0].role, 'developer');
  assert.deepEqual(plan.request.tools, original.tools);
  const archive = plan.request.input.find(history.isArchive);
  assert.ok(archive.content.some(part => part.text?.includes(plan.handoffFile)));
  assert.equal(history.readArchive(archive).records.length, 0);
});

test('第二次轮换生成独立交接文档，旧文档保留且记录不嵌套', async () => {
  const path = await stateFile();
  let first;
  for (let i = 0; i <= 90; i++) first = await counter.reserve(bodyFor(i), context(), path);
  assert.equal(typeof first.handoffFile, 'string');
  const previousDocument = await readFile(first.handoffFile, 'utf8');
  let second;
  for (let i = 91; i <= 180; i++) second = await counter.reserve(bodyFor(i), context(), path);
  assert.equal(second.generation, 2);
  assert.notEqual(second.handoffFile, first.handoffFile);
  assert.equal(await readFile(first.handoffFile, 'utf8'), previousDocument);
  assert.ok((await readFile(second.handoffFile, 'utf8')).includes('步骤 179 完成'));
  assert.ok(!history.readArchive(second.request.input.find(history.isArchive)).records.some(history.isArchive));
});

test('文档续接保留原生图片、未完成调用及已有归档的原始记录', async () => {
  const path = await stateFile();
  const original = bodyFor(90);
  original.input[1].content = [{ type: 'input_text', text: '参照图片修复' },
    { type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'high' }];
  original.input = history.archiveHistory(original.input, history.safeCut(original.input, 4));
  original.input.push({ type: 'function_call', call_id: 'pending-document', name: 'exec', arguments: '{}' });
  const plan = await counter.reserve(original, context(), path);
  assert.equal(typeof plan.handoffFile, 'string');
  assert.ok((await readFile(plan.handoffFile, 'utf8')).includes('参照图片修复'));
  const archive = plan.request.input.find(history.isArchive);
  const restored = history.readArchive(archive);
  assert.ok(restored.attachments.some(part => part.type === 'input_image' && part.image_url.endsWith('YWJj')));
  assert.ok(!restored.records.some(history.isArchive));
  assert.ok(plan.request.input.some(item => item.call_id === 'pending-document' && item.type === 'function_call'));
});

test('guard 拒绝没有交接文档凭证的新会话计划', async () => {
  const path = await stateFile();
  const { request, ...plan } = await counter.reserve(bodyFor(), context(), path);
  delete plan.handoffFile;
  request.client_metadata[policy.MARKER] = JSON.stringify({ ...plan, proof: options.guardToken });
  const rejected = [];
  guard.onRequest(request, { ...context(), reject: (...args) => rejected.push(args) });
  assert.equal(rejected[0]?.[0], 503);
});

test('持久化恢复和连续第二次切换保持正确轮数', async () => {
  const path = await stateFile();
  for (let i = 0; i < 90; i++) await counter.reserve(bodyFor(i), context(), path);
  const first = await counter.reserve(bodyFor(90), context(), path);
  for (let i = 91; i < 180; i++) await counter.reserve(bodyFor(i), context(), path);
  const second = await counter.reserve(bodyFor(180), context(), path);
  assert.equal(second.generation, 2);
  assert.equal(second.rounds, 1);
  assert.notEqual(second.upstreamId, first.upstreamId);
  const reloaded = await counter.reserve(bodyFor(181), context(), path);
  assert.equal(reloaded.upstreamId, second.upstreamId);
  assert.equal(reloaded.rounds, 2);
  const persisted = await readFile(path, 'utf8');
  assert.ok(!persisted.includes('/example/project/main.py'));
  assert.ok(!persisted.includes('修复任务'));
});

test('独立会话和并发调用不会互相覆盖状态', async () => {
  const path = await stateFile();
  const jobs = Array.from({ length: 12 }, () => counter.reserve(bodyFor(), context('same'), path));
  const plans = await Promise.all(jobs);
  assert.deepEqual(plans.map(p => p.rounds), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const other = bodyFor();
  other.client_metadata['x-codex-turn-metadata'] = JSON.stringify({ thread_id: 'child-thread' });
  assert.equal((await counter.reserve(other, context('same'), path)).rounds, 1);
});

test('模型、窗口、历史前缀变化不重置计数或退回旧供应商会话', async () => {
  const path = await stateFile();
  let latest;
  for (let i = 0; i < 60; i++) latest = await counter.reserve(bodyFor(i), context(), path);
  const firstId = latest.upstreamId;
  const compacted = bodyFor(0);
  compacted.model = 'chat/other-model';
  compacted.client_metadata['x-codex-window-id'] = 'window-B';
  for (let i = 60; i < 90; i++) latest = await counter.reserve(compacted, { ...context(), model: compacted.model }, path);
  assert.equal(latest.rounds, 90);
  assert.equal(latest.upstreamId, firstId);
  const switched = await counter.reserve(compacted, context(), path);
  assert.equal(switched.rounds, 1);
  assert.equal(switched.generation, 1);
  assert.notEqual(switched.upstreamId, firstId);
  const revised = bodyFor(10);
  revised.input[1].content = '更正之前的目标，保留计数。';
  const after = await counter.reserve(revised, context(), path);
  assert.equal(after.rounds, 2);
  assert.equal(after.generation, 1);
  assert.equal(after.request.prompt_cache_key, switched.upstreamId);
});

test('并行工具按实际请求计数，到第 91 次才轮换', async () => {
  const path = await stateFile();
  const body = bodyFor();
  const first = await counter.reserve(body, context(), path);
  for (let i = 1; i <= 90; i++) {
    body.input.push({ type: 'function_call', call_id: `parallel-${i}-a`, name: 'a', arguments: '{}' },
      { type: 'function_call', call_id: `parallel-${i}-b`, name: 'b', arguments: '{}' },
      { type: 'function_call_output', call_id: `parallel-${i}-a`, output: 'a done' },
      { type: 'function_call_output', call_id: `parallel-${i}-b`, output: 'b done' });
    const next = await counter.reserve(body, context(), path);
    assert.equal(next.generation, i < 90 ? 0 : 1, `实际第 ${i + 1} 次请求`);
    if (i < 90) assert.equal(next.upstreamId, first.upstreamId);
    else assert.notEqual(next.upstreamId, first.upstreamId);
  }
});

test('归档前缀修订和明文压缩只重算归档边界，保持供应商身份及计数', async () => {
  const path = await stateFile();
  const first = await counter.reserve(bodyFor(90), context(), path);
  assert.ok(first.cut > 0);
  const revised = bodyFor(90);
  revised.input[1].content = '任务目标已修订。';
  const second = await counter.reserve(revised, context(), path);
  assert.equal(second.rounds, 2);
  assert.equal(second.upstreamId, first.upstreamId);
  assert.equal(history.readArchive(second.request.input.find(history.isArchive)).records[0].content, '任务目标已修订。');
  const compacted = bodyFor(0);
  compacted.client_metadata['x-codex-window-id'] = 'window-C';
  const third = await counter.reserve(compacted, context(), path);
  assert.equal(third.cut, 0);
  assert.equal(third.rounds, 3);
  assert.equal(third.request.prompt_cache_key, first.upstreamId);
});

test('v1 状态迁移保留旧记录并绑定全新供应商身份', async () => {
  const path = await stateFile();
  const legacy = { oldHash: { generation: 1, rounds: 89, upstreamId: 'old-upstream', cut: 5, seenAt: 1 } };
  await writeFile(path, JSON.stringify({ version: 1, windows: legacy }));
  const next = await counter.reserve(bodyFor(90), context(), path);
  assert.equal(next.rounds, 1);
  assert.notEqual(next.request.prompt_cache_key, 'old-upstream');
  assert.notEqual(next.request.prompt_cache_key, 'original-session');
  const persisted = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(persisted.version, 2);
  assert.deepEqual(persisted.legacyWindows, legacy);
});

test('未完成的并行工具调用留在原生历史，完成工具成对归档', () => {
  const input = inputFor(90);
  input.push({ type: 'reasoning', id: 'reason-current', summary: [] });
  input.push({ type: 'function_call', call_id: 'pending-a', name: 'a', arguments: '{}' });
  input.push({ type: 'function_call', call_id: 'pending-b', name: 'b', arguments: '{}' });
  input.push({ type: 'function_call_output', call_id: 'pending-a', output: '已完成 a' });
  const cut = history.safeCut(input, 4);
  const packed = history.archiveHistory(input, cut);
  assert.ok(packed.some(item => item.call_id === 'pending-b' && item.type === 'function_call'));
  assert.ok(packed.some(item => item.call_id === 'pending-a' && item.type === 'function_call_output'));
  assert.equal(history.readArchive(packed.find(history.isArchive)).records.filter(item => item.call_id === 'call_0').length, 2);
});

test('归档图片仍以原生附件发送且二次归档不嵌套', () => {
  const input = inputFor(90);
  input[1].content = [{ type: 'input_text', text: '参照此图' }, { type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'high' }];
  const packed = history.archiveHistory(input, history.safeCut(input, 4));
  const archive = packed.find(history.isArchive);
  assert.ok(archive.content.some(part => part.type === 'input_image' && part.image_url.endsWith('YWJj')));
  const packedAgain = history.archiveHistory([...packed, ...inputFor(10).slice(2)], packed.length);
  const records = history.readArchive(packedAgain.find(history.isArchive)).records;
  assert.ok(!records.some(history.isArchive));
  assert.equal(records[0].content[1].archived_attachment, 1);
});

test('有悬空引用或密文压缩时明确拒绝丢失上下文的续接', async () => {
  const path = await stateFile();
  for (const extra of [{ previous_response_id: 'resp_remote' }, { conversation: 'conv_remote' }, { input: [{ type: 'compaction', encrypted_content: 'opaque-only' }] }]) {
    await assert.rejects(counter.reserve({ ...bodyFor(90), ...extra }, context(), path), /完整历史|文字交接/);
  }
});

test('损坏状态文件不重置成空计数', async () => {
  const path = await stateFile();
  await writeFile(path, '{broken');
  await assert.rejects(counter.reserve(bodyFor(), context(), path));
});

test('其他模型不受影响，hook 未执行时只拒绝目标供应商', () => {
  const rejected = [];
  const other = { ...bodyFor(), model: 'other/test-model' };
  assert.equal(guard.onRequest(other, { ...context(), model: other.model, state: {}, reject: (...args) => rejected.push(args) }), undefined);
  assert.equal(rejected.length, 0);
  guard.onRequest(bodyFor(), { ...context(), state: {}, reject: (...args) => rejected.push(args) });
  assert.equal(rejected[0][0], 503);
});

test('hook 提前封装全部原文，后续删除旧工具时仍保留历史和当前调用', async () => {
  const path = await stateFile();
  const original = bodyFor(90);
  original.input.push({ type: 'function_call', call_id: 'pending-current', name: 'exec', arguments: '{}' });
  const plan = await counter.reserve(original, context(), path);
  const rewritten = plan.request;
  rewritten.input = rewritten.input.filter(item => !/^call_(?:[0-9]|[1-7][0-9]|8[0-4])$/.test(item.call_id || ''));
  assert.ok(rewritten.input.some(item => item.type === 'function_call' && item.call_id === 'pending-current'));
  const packed = history.readArchive(rewritten.input.find(history.isArchive));
  assert.deepEqual([...packed.records, ...rewritten.input.filter(item => !history.isArchive(item) && item.role !== 'developer')], original.input.filter(item => item.role !== 'developer'));
});

test('损坏交接包在计数提交前拒绝，不能发送旧供应商会话', async () => {
  const path = await stateFile();
  const first = await counter.reserve(bodyFor(), context(), path);
  const malformed = bodyFor(90);
  malformed.input[1] = { role: 'user', content: [{ type: 'input_text', text: history.ARCHIVE_HEADER }, { type: 'input_text', text: '{broken' }] };
  await assert.rejects(counter.reserve(malformed, context(), path), /交接包/);
  const after = await counter.reserve(bodyFor(), context(), path);
  assert.equal(after.rounds, 2);
  assert.equal(after.upstreamId, first.upstreamId);
});

test('缺失 hook 时不能用客户端伪造的 marker 绕过拒绝', () => {
  const body = bodyFor();
  body.client_metadata['x-magpie-chat-autonew'] = JSON.stringify({ version: 1, rounds: 1, cut: 0 });
  const rejected = [];
  guard.onRequest(body, { ...context(), state: {}, reject: (...args) => rejected.push(args) });
  assert.equal(rejected[0]?.[0], 503);
});

test('独立进程共享 state 时跨阈值不丢计数，崩溃锁可恢复', async () => {
  const path = await stateFile();
  let first;
  for (let i = 0; i < 89; i++) first = await counter.reserve(bodyFor(), context(), path);
  await writeFile(`${path}.lock`, JSON.stringify({ pid: 2147483647, token: 'dead-process-test' }));
  const fixture = new URL('../test-support/reserve-worker.mjs', import.meta.url);
  const children = [];
  let ready = 0;
  const plans = await Promise.all(Array.from({ length: 12 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(fixture), path], { windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.push(child);
    child.on('message', () => { if (++ready === 12) for (const worker of children) worker.send('go'); });
    let output = '', errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve(JSON.parse(output)) : reject(new Error(errors || `exit ${code}`)));
  })));
  assert.equal(plans.filter(plan => plan.upstreamId === first.upstreamId).length, 1);
  assert.deepEqual(plans.filter(plan => plan.generation === 1).map(plan => plan.rounds).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});
