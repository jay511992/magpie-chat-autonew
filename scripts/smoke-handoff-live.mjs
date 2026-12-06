import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHandoff } from '../src/handoff.mjs';
import { isArchive, readArchive } from '../src/history.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie');
const model = process.env.MAGPIE_HANDOFF_SMOKE_MODEL || 'chat/gpt-6-astra';
const report = { kind: '一次真实供应商请求，验证首次接管从文档恢复；不代表实网 90 轮阈值验收', model, passed: false };
const started = Date.now();
try {
  const gateway = JSON.parse(await readFile(join(config, 'gateway.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(join(config, 'local-plugins', 'magpie-chat-autonew', 'package.json'), 'utf8'));
  report.version = manifest.version;
  assert.equal(manifest.version, '0.1.2');
  const taskId = `HANDOFF_DOCUMENT_LIVE_OK_${randomUUID()}`;
  const nextStep = '保留步骤1，从步骤2继续';
  const input = [{ role: 'user', content: `这是交接验证用上下文，无需执行工具。项目代号为 ${taskId}。下一步为 ${nextStep}。` }];
  for (let i = 1; i <= 6; i++) input.push({ role: 'assistant', content: `验证记录 ${i}，保留已有进度。` });
  input.push({ role: 'user', content: '根据交接记录恢复任务，只输出“项目代号|下一步”的实际值。不要解释，不要执行工具。' });
  const thread = randomUUID();
  const body = { model, input, stream: false, max_output_tokens: 256, prompt_cache_key: thread,
    client_metadata: { 'x-codex-window-id': thread, 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread, request_kind: 'regular' }) } };
  // Loopback access uses Magpie's native local access; no provider key is read
  // or passed here. A failed real request is recorded once, without retrying.
  const response = await fetch(`http://${gateway.addr}/v1/responses`, { method: 'POST', headers: {
    'content-type': 'application/json', 'user-agent': 'codex_cli_rs/0.174.0', originator: 'codex_cli_rs',
    'session-id': thread, 'thread-id': thread,
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  report.status = response.status;
  const raw = await response.text();
  assert.equal(response.status, 200, raw);
  const reply = JSON.parse(raw);
  const text = (reply.output || []).flatMap(item => item.content || []).filter(part => part.type === 'output_text').map(part => part.text).join('\n');
  report.output = text;
  report.usage = reply.usage;
  assert.ok(text.includes(taskId) && text.includes(nextStep), '真实模型未从交接记录恢复项目代号和下一步');
  const state = JSON.parse(await readFile(join(config, 'chat-autonew', 'state.json'), 'utf8'));
  let handoff;
  for (const session of Object.values(state.sessions).filter(value => value.seenAt >= started && value.handoffFile)) {
    const restored = await readHandoff(session.handoffFile);
    if (!restored.some(item => isArchive(item) && readArchive(item).records.some(record => JSON.stringify(record).includes(taskId)))) continue;
    handoff = session;
    break;
  }
  assert.ok(handoff, '真实安装未生成包含早期任务记录的交接文档');
  report.handoffFile = handoff.handoffFile;
  report.upstreamId = handoff.upstreamId;
  report.rounds = handoff.rounds;
  assert.equal(handoff.rounds, 1);
  report.passed = true;
} catch (error) {
  report.error = error.stack;
  process.exitCode = 1;
} finally {
  await mkdir(join(project, 'evidence'), { recursive: true });
  await writeFile(join(project, 'evidence', 'live-handoff-0.1.2-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
