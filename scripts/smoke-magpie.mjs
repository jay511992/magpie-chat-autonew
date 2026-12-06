import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHIVE_HEADER } from '../src/history.mjs';
import { readHandoff } from '../src/handoff.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binary = process.env.MAGPIE_BINARY || 'magpie';
const bun = process.env.MAGPIE_BUN_BINARY || process.env.MAGPIE_BUN;
const evidence = join(project, 'evidence');
await mkdir(evidence, { recursive: true });
const root = await mkdtemp(join(evidence, 'host-'));
const config = join(root, 'config', 'magpie');
await mkdir(config, { recursive: true });
const env = { ...process.env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'),
  XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'), CODEX_HOME: join(root, 'home', '.codex'),
  CLAUDE_CONFIG_DIR: join(root, 'home', '.claude'), ...(bun ? { MAGPIE_BUN: bun } : {}), MAGPIE_NO_ACCOUNTS: '1', MAGPIE_PLUGIN_MARKET: 'off' };
await mkdir(env.HOME, { recursive: true });
const received = [], checks = [];
const handoffs = new Map();
const targetProviders = ['chat', 'xingchiapi', 'omni-gpt'];
const originalHeaders = Object.fromEntries([...targetProviders, 'other'].map(id => [id, {
  'session-id': `legacy-${id}-session`, 'x-codex-window-id': `legacy-${id}-window`,
  ...(id === 'omni-gpt' ? { 'thread-id': 'legacy-omni-thread' } : {})
}]));
let gateway;
const report = { kind: '真实 Magpie 宿主 + 本地模拟上游；不代表供应商实网 90 轮验收', providers: targetProviders, root, checks };
const cli = args => {
  const result = spawnSync(binary, args, { cwd: project, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
  if (result.status !== 0) throw new Error(`magpie ${args[0]} failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout;
};
const upstream = createServer(async (req, res) => {
  try {
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model' }] })); return; }
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    const provider = req.url.split('/')[1];
    if (targetProviders.includes(provider) && !handoffs.has(body.prompt_cache_key)) {
      // Check from inside the upstream handler: the document and committed
      // state must already exist before the new conversation reaches it.
      const state = JSON.parse(await readFile(join(config, 'chat-autonew', 'state.json'), 'utf8'));
      const session = Object.values(state.sessions).find(value => value.upstreamId === body.prompt_cache_key);
      assert.ok(session?.handoffFile, '上游收到新会话前缺少已提交的交接文档路径');
      const restored = await readHandoff(session.handoffFile);
      assert.ok(body.input.some(item => item.content?.some?.(part => part.text?.includes(session.handoffFile) && part.text.includes('从交接文档继续'))));
      if (session.generation > 0) assert.ok(restored.some(item => item.content?.[0]?.text === ARCHIVE_HEADER));
      handoffs.set(body.prompt_cache_key, { provider, generation: session.generation, file: session.handoffFile,
        documentItems: restored.length, existedBeforeUpstream: true });
    }
    received.push({ provider, headers: req.headers, body });
    const n = received.length;
    const response = { id: `resp_${n}`, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: body.model,
      output: [{ id: `msg_${n}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '继续完成当前任务', annotations: [] }] }],
      usage: { input_tokens: 100, output_tokens: 6, total_tokens: 106 } };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('response.created', { response: { ...response, status: 'in_progress', output: [], usage: null } });
      event('response.output_text.delta', { output_index: 0, content_index: 0, item_id: `msg_${n}`, delta: '继续完成当前任务' });
      event('response.completed', { response });
      res.end();
    } else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response)); }
  } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: { message: error.message } })); }
});
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
const closing = server => new Promise(resolve => server.close(resolve));

try {
  const upPort = await listen(upstream);
  const probe = createServer();
  const port = await listen(probe);
  await closing(probe);
  env.MAGPIE_ADDR = `127.0.0.1:${port}`;
  report.version = cli(['--version']).trim();
  await writeFile(join(config, 'providers.json'), JSON.stringify({ noAutoGroups: true, providers: [...targetProviders, 'other'].map(id => ({ id, name: id,
    key: 'fixture-not-a-real-key', responses: `http://127.0.0.1:${upPort}/${id}/v1`, baseAPI: 'responses', models: ['test-model', 'other-model'],
    headers: id === 'chat' ? { 'session-id': '${threadId}', 'thread-id': '${threadId}', 'x-codex-window-id': 'drifted-chat-window' }
      : originalHeaders[id] })) }));
  // Reproduce an upgrade from 0.1.0: chat already has its original backup,
  // while the other providers still need their first backup.
  const installed = join(config, 'local-plugins', 'magpie-chat-autonew');
  await mkdir(installed, { recursive: true });
  const legacyBackup = { provider: 'chat', headers: originalHeaders.chat, savedAt: '2026-12-01T00:00:00.000Z' };
  await writeFile(join(installed, 'install-backup.json'), JSON.stringify(legacyBackup));
  await writeFile(join(config, 'settings.json'), JSON.stringify({ proxy: 'direct', stats: false, groupPatience: -1 }));
  const filterPath = join(config, 'fixture-filter.middleware.mjs');
  await writeFile(filterPath, `export function onRequest(body) {
    if (body.client_metadata?.fixture_filter !== 'yes') return;
    body.input = body.input.filter(item => !/^call_(?:[1-9]|[1-7][0-9]|8[0-5])$/.test(item.call_id || ''));
    return body;
  }\n`);
  const filters = [{ spec: filterPath }];
  if (process.env.MAGPIE_SMOKE_HISTORY_TRIM) filters.push({ spec: process.env.MAGPIE_SMOKE_HISTORY_TRIM,
    options: { trimResponses: true, compressToolResults: false, preserveSystemPrompt: true } });
  if (process.env.MAGPIE_SMOKE_CODEX_HISTORY) filters.push({ spec: process.env.MAGPIE_SMOKE_CODEX_HISTORY,
    options: { providers: Object.fromEntries(targetProviders.map(id => [`magpie:${id}`, { historyFilter: true, preserveEncryptedInclude: true }])) } });
  await writeFile(join(config, 'plugins.json'), JSON.stringify({ plugins: filters }));
  report.historyFilters = filters.map(filter => filter.spec);
  const out = createWriteStream(join(root, 'gateway.log'));
  const serverBinary = process.platform === 'win32' ? binary.replace(/\.com$/i, '.exe') : binary;
  gateway = spawn(serverBinary, ['serve'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  gateway.stdout.pipe(out); gateway.stderr.pipe(out);
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const res = await fetch(base, { signal: AbortSignal.timeout(500) }); if (res.ok) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(ready, '隔离网关未能启动，查看 gateway.log');
  const candidate = process.env.MAGPIE_SMOKE_PACKAGE || project;
  const installation = spawnSync('pwsh', ['-NoProfile', '-File', join(candidate, 'scripts', 'install.ps1'), '-Magpie', binary,
    '-ConfigDirectory', config], { cwd: project, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
  await writeFile(join(root, 'install.log'), `${installation.stdout || ''}\n${installation.stderr || ''}`);
  assert.equal(installation.status, 0, `安装脚本失败：${installation.stdout}\n${installation.stderr}`);
  report.install = installation.stdout.trim();
  const backupPath = join(installed, 'install-backup.json');
  const upgradedBackup = JSON.parse(await readFile(backupPath, 'utf8'));
  assert.equal(upgradedBackup.version, 2);
  for (const provider of targetProviders) assert.deepEqual(upgradedBackup.providers[provider].headers, originalHeaders[provider]);
  assert.equal(Date.parse(upgradedBackup.providers.chat.savedAt), Date.parse(legacyBackup.savedAt));
  const checkBackupUnchanged = current => {
    assert.equal(current.version, upgradedBackup.version);
    assert.deepEqual(Object.keys(current.providers), Object.keys(upgradedBackup.providers));
    for (const provider of targetProviders) {
      assert.deepEqual(current.providers[provider].headers, upgradedBackup.providers[provider].headers);
      // PowerShell may normalize trailing fractional zeroes in JSON dates.
      assert.equal(Date.parse(current.providers[provider].savedAt), Date.parse(upgradedBackup.providers[provider].savedAt));
    }
  };
  const tokenBefore = await readFile(join(installed, 'guard-token.txt'), 'utf8');
  const installedSettings = JSON.parse(await readFile(join(config, 'plugins.json'), 'utf8'));
  assert.deepEqual(installedSettings.plugins.find(entry => entry.spec === installed).options.providers, targetProviders);
  checks.push({ check: '发行包安装，旧版 chat 备份迁移保留，另两个供应商原值分别备份', passed: true });
  const input = [{ role: 'developer', content: '只改 /example/project/main.py；阈值 90。' }, { role: 'user', content: '修复任务，继续执行；不要重新开始。' }];
  const request = async (items, overrides = {}, session = 'client-session-A') => {
    const body = { model: 'chat/test-model', input: items, instructions: 'Continue the authorized task.', stream: false,
      prompt_cache_key: session, ...overrides, client_metadata: { 'x-codex-window-id': 'context-window-A',
        'x-codex-turn-metadata': JSON.stringify({ thread_id: session, request_kind: 'regular' }),
        fixture_filter: session === 'client-filtered' ? 'yes' : 'no', ...overrides.client_metadata } };
    const res = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json',
      'user-agent': 'codex_cli_rs/0.174.0', originator: 'codex_cli_rs', 'session-id': session, 'thread-id': session }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    return { status: res.status, text: await res.text() };
  };
  for (let round = 1; round <= 182; round++) {
    for (const provider of targetProviders) {
      const reply = await request(input, { stream: round === 91 || round === 181,
        model: `${provider}/${round >= 61 && round <= 120 ? 'other-model' : 'test-model'}`,
        client_metadata: { 'x-codex-window-id': round < 61 ? 'window-A' : 'window-B' } });
      assert.equal(reply.status, 200, reply.text);
      const sent = received.at(-1);
      assert.equal(sent.provider, provider);
      if ([1, 90, 91, 92, 180, 181, 182].includes(round)) {
        checks.push({ provider, round, cache: sent.body.prompt_cache_key, headerSession: sent.headers['session-id'], headerThread: sent.headers['thread-id'],
          headerWindow: sent.headers['x-codex-window-id'], metadata: sent.body.client_metadata, itemCount: sent.body.input.length });
      }
      const newId = sent.body.prompt_cache_key;
      assert.notEqual(newId, 'client-session-A');
      assert.equal(sent.headers['session-id'], newId, `${provider} 第 ${round} 轮的 session-id header 未同步`);
      assert.equal(sent.headers['thread-id'], newId, `${provider} 第 ${round} 轮的 thread-id header 未同步`);
      assert.equal(sent.headers['x-codex-window-id'], newId, `${provider} 第 ${round} 轮的 window header 未同步`);
      assert.ok(!Object.hasOwn(sent.body.client_metadata, 'x-magpie-chat-autonew'), '内部凭证不能发送上游');
      if (round > 90) {
        const archive = sent.body.input.find(item => item.content?.[0]?.text?.startsWith('MAGPIE CHAT CONTINUATION'));
        assert.ok(archive, '新窗口缺少交接历史');
        const records = JSON.parse(archive.content[1].text);
        assert.equal(records[0].content, '修复任务，继续执行；不要重新开始。');
        assert.equal(sent.body.input[0].role, 'developer');
        assert.ok(sent.body.input.some(item => item.type === 'function_call_output' && item.call_id === `call_${round - 1}`));
      }
      if (round === 91 || round === 181) assert.match(reply.text, /response\.completed/);
    }
    input.push({ type: 'function_call', call_id: `call_${round}`, name: 'exec', arguments: JSON.stringify({ round }) },
      { type: 'function_call_output', call_id: `call_${round}`, output: `第 ${round} 步完成，继续下一步` });
  }
  for (const provider of targetProviders) {
    const at = round => checks.find(x => x.provider === provider && x.round === round).cache;
    assert.equal(at(90), at(1));
    assert.notEqual(at(90), at(91));
    assert.equal(at(91), at(180));
    assert.notEqual(at(91), at(181));
    assert.equal(at(181), at(182));
    checks.push({ provider, check: '182 次请求、两次轮换、切模型/window、工具续接与 SSE', passed: true });
  }
  assert.equal(new Set(checks.filter(x => [1, 91, 181].includes(x.round)).map(x => x.cache)).size, 9);
  assert.equal(handoffs.size, 9);
  checks.push({ check: '三个供应商共 9 个新会话均在上游接收前写好并读回交接文档，新请求携带文档路径与继续说明', passed: true });
  report.roundRequests = 182 * targetProviders.length;
  checks.push({ check: '同一客户端线程交错使用三个供应商，计数及供应商身份相互独立', passed: true });

  const otherReply = await request(input, { model: 'other/test-model' });
  assert.equal(otherReply.status, 200, otherReply.text);
  assert.equal(received.at(-1).body.prompt_cache_key, 'client-session-A');
  assert.equal(received.at(-1).body.input.length, input.length);
  checks.push({ check: '其他供应商放行，原历史与会话未改写', passed: true });
  const beforeReject = received.length;
  const reject = await request(input, { previous_response_id: 'resp_remote_only' }, 'client-reject');
  assert.equal(reject.status, process.env.MAGPIE_SMOKE_CODEX_HISTORY ? 400 : 409, reject.text);
  assert.equal(received.length, beforeReject);
  checks.push({ check: '仅有服务器引用时拒绝，未向上游发送', passed: true });
  const filteredInput = [...input.slice(0, 2)];
  for (let i = 1; i <= 90; i++) filteredInput.push({ type: 'function_call', call_id: `call_${i}`, name: 'exec', arguments: '{}' },
    { type: 'function_call_output', call_id: `call_${i}`, output: '已完成' });
  filteredInput.push({ type: 'function_call', call_id: 'pending-current', name: 'exec', arguments: '{}' });
  const filteredReply = await request(filteredInput, {}, 'client-filtered');
  assert.equal(filteredReply.status, 200, filteredReply.text);
  assert.ok(received.at(-1).body.input.some(item => item.type === 'function_call' && item.call_id === 'pending-current'));
  assert.notEqual(received.at(-1).body.prompt_cache_key, 'client-filtered');
  const filteredSent = received.at(-1).body.input;
  const filteredArchive = filteredSent.find(item => item.content?.[0]?.text === ARCHIVE_HEADER);
  const recovered = [...JSON.parse(filteredArchive.content[1].text), ...filteredSent.filter(item => item.role !== 'developer' && item !== filteredArchive)];
  const expectedRecords = filteredInput.filter(item => item.role !== 'developer');
  assert.deepEqual(recovered.slice(0, expectedRecords.length), expectedRecords);
  // Magpie itself completes an interrupted call before sending it upstream.
  assert.deepEqual(recovered.slice(expectedRecords.length), [{ type: 'function_call_output', call_id: 'pending-current',
    output: '[The result of this tool call is unavailable: the turn was interrupted.]' }]);
  checks.push({ check: '历史过滤链后完整恢复早期正文和工具记录，当前未完成工具仍原生续接', passed: true });
  const beforeMalformed = received.length;
  const malformed = await request([{ role: 'user', content: [{ type: 'input_text', text: ARCHIVE_HEADER },
    { type: 'input_text', text: '{broken' }] }], {}, 'client-malformed');
  assert.equal(malformed.status, 409, malformed.text);
  assert.equal(received.length, beforeMalformed);
  checks.push({ check: '损坏归档返回409，未发送旧供应商会话', passed: true });

  // Make the handoff directory unavailable at an actual rollover. The failed
  // attempt must consume neither a new UUID nor a counter reservation.
  for (let round = 1; round <= 90; round++) {
    const reply = await request(input.slice(0, 2), {}, 'client-document-failure');
    assert.equal(reply.status, 200, reply.text);
  }
  const stateFile = join(config, 'chat-autonew', 'state.json');
  const stateBeforeFailure = await readFile(stateFile, 'utf8');
  const beforeDocumentFailure = received.length;
  const handoffDirectory = join(config, 'chat-autonew', 'handoffs');
  await rename(handoffDirectory, `${handoffDirectory}-saved`);
  await writeFile(handoffDirectory, 'fixture: unavailable handoff directory');
  try {
    const rejected = await request(input, {}, 'client-document-failure');
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(received.length, beforeDocumentFailure);
    assert.equal(await readFile(stateFile, 'utf8'), stateBeforeFailure);
  } finally {
    await unlink(handoffDirectory);
    await rename(`${handoffDirectory}-saved`, handoffDirectory);
  }
  const resumedDocument = await request(input, {}, 'client-document-failure');
  assert.equal(resumedDocument.status, 200, resumedDocument.text);
  const stateAfterRecovery = JSON.parse(await readFile(stateFile, 'utf8'));
  const recoveredSession = Object.values(stateAfterRecovery.sessions).find(value => value.upstreamId === received.at(-1).body.prompt_cache_key);
  assert.equal(recoveredSession.generation, 1);
  assert.equal(recoveredSession.rounds, 1);
  checks.push({ check: '第 91 次交接文档写入失败返回409，无上游请求且状态不变；目录恢复后从文档切换成功', passed: true });

  // Keep the guard loaded while removing the asynchronous hook, reproducing
  // host startup/failure rather than trusting a client-supplied success marker.
  const guardOnly = join(config, 'fixture-guard');
  await mkdir(guardOnly, { recursive: true });
  await cp(join(installed, 'src'), join(guardOnly, 'src'), { recursive: true });
  await writeFile(join(guardOnly, 'package.json'), JSON.stringify({ name: 'fixture-guard', version: '1.0.0',
    magpie: { middleware: './src/guard.middleware.mjs' } }));
  const pluginSettings = JSON.parse(await readFile(join(config, 'plugins.json'), 'utf8'));
  const protectedOptions = pluginSettings.plugins.find(entry => entry.spec === installed).options;
  cli(['plugin', 'add', guardOnly]);
  cli(['plugin', 'options', guardOnly, JSON.stringify(protectedOptions)]);
  cli(['plugin', 'off', installed]);
  for (const provider of targetProviders) {
    const beforeForged = received.length;
    const forged = await request([{ role: 'user', content: 'continue' }], { model: `${provider}/test-model`, client_metadata: {
      'x-magpie-chat-autonew': JSON.stringify({ version: 2, generation: 0, rounds: 1, cut: 0,
        upstreamId: randomUUID(), proof: 'client-forged' }) } }, 'client-forged');
    assert.equal(forged.status, 503, forged.text);
    assert.equal(received.length, beforeForged);
  }
  cli(['plugin', 'off', guardOnly]);
  cli(['plugin', 'on', installed]);
  checks.push({ check: '三个供应商在异步hook缺失且伪造marker时均返回503，未发送上游', passed: true });
  const stateBeforeReinstall = JSON.parse(await readFile(join(config, 'chat-autonew', 'state.json'), 'utf8'));
  const disable = spawnSync('pwsh', ['-NoProfile', '-File', join(candidate, 'scripts', 'install.ps1'), '-Magpie', binary,
    '-ConfigDirectory', config, '-Disable'], { cwd: project, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(disable.status, 0, `${disable.stdout}\n${disable.stderr}`);
  const disabledProviders = JSON.parse(await readFile(join(config, 'providers.json'), 'utf8')).providers;
  for (const provider of targetProviders) {
    const disabledConfig = disabledProviders.find(item => item.id === provider);
    assert.deepEqual(disabledConfig.headers, originalHeaders[provider]);
  }
  const reinstall = spawnSync('pwsh', ['-NoProfile', '-File', join(candidate, 'scripts', 'install.ps1'), '-Magpie', binary,
    '-ConfigDirectory', config], { cwd: project, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(reinstall.status, 0, `${reinstall.stdout}\n${reinstall.stderr}`);
  const pluginsAfterReinstall = JSON.parse(await readFile(join(config, 'plugins.json'), 'utf8')).plugins;
  assert.ok(!pluginsAfterReinstall.find(entry => entry.spec.endsWith('magpie-chat-autonew'))?.off, '重新安装后插件仍处于关闭状态');
  checkBackupUnchanged(JSON.parse(await readFile(backupPath, 'utf8')));
  assert.equal(await readFile(join(installed, 'guard-token.txt'), 'utf8'), tokenBefore);
  assert.deepEqual(JSON.parse(await readFile(join(config, 'chat-autonew', 'state.json'), 'utf8')), stateBeforeReinstall);
  for (const provider of targetProviders) {
    const continued = await request(input, { model: `${provider}/test-model` });
    assert.equal(continued.status, 200, continued.text);
    assert.equal(received.at(-1).body.prompt_cache_key, checks.find(x => x.provider === provider && x.round === 182).cache);
  }
  checks.push({ check: '停用精确恢复三个供应商原 header，重装保留备份/凭证/计数，活动会话继续', passed: true });
  // A machine with only chat keeps the original installation entry point.
  const allProviders = JSON.parse(await readFile(join(config, 'providers.json'), 'utf8'));
  await writeFile(join(config, 'providers.json'), JSON.stringify({ ...allProviders,
    providers: allProviders.providers.filter(item => item.id === 'chat' || item.id === 'other') }));
  const chatOnly = spawnSync('pwsh', ['-NoProfile', '-File', join(candidate, 'scripts', 'install.ps1'), '-Magpie', binary,
    '-ConfigDirectory', config], { cwd: project, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(chatOnly.status, 0, `${chatOnly.stdout}\n${chatOnly.stderr}`);
  const chatOnlySettings = JSON.parse(await readFile(join(config, 'plugins.json'), 'utf8'));
  assert.deepEqual(chatOnlySettings.plugins.find(entry => entry.spec === installed).options.providers, ['chat']);
  checkBackupUnchanged(JSON.parse(await readFile(backupPath, 'utf8')));
  checks.push({ check: '仅配置 chat 的机器仍可安装，缺少的新供应商不影响原入口或已有备份', passed: true });
  const loaded = JSON.parse(cli(['plugin', 'list', '--json']));
  report.loaded = { loaded: loaded.loaded?.map(entry => ({ spec: entry.spec, error: entry.error })), middleware: loaded.middleware };
  report.state = JSON.parse(await readFile(join(config, 'chat-autonew', 'state.json'), 'utf8'));
  report.handoffs = [...handoffs.values()];
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = error.stack;
  process.exitCode = 1;
} finally {
  if (gateway && gateway.exitCode === null) {
    // .com is a Windows console launcher; start the actual server above so its
    // pid and only its own Bun descendants are owned by this smoke test.
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(gateway.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    else gateway.kill();
  }
  upstream.closeAllConnections();
  await closing(upstream);
  await writeFile(join(evidence, 'smoke-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ passed: report.passed, error: report.error, checks: report.checks, root }, null, 2));
}
