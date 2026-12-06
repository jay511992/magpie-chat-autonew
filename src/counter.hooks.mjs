import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { archiveHistory, historyReplies, requirePortableHistory, safeCut } from './history.mjs';
import { prepareHandoff } from './handoff.mjs';
import { MARKER, isCompacting, matches, optionsOf, turnMetadata } from './policy.mjs';
import { loadState, saveState, withStateLock } from './state.mjs';

let queue = Promise.resolve();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const statePath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'chat-autonew', 'state.json');

export function reserve(body, ctx, path = statePath()) {
  const job = queue.then(() => withStateLock(path, ctx.signal, async () => {
    const options = optionsOf(ctx.options);
    requirePortableHistory(body);
    const input = Array.isArray(body.input) ? body.input : [{ role: 'user', content: body.input || '' }];
    const metadata = body.client_metadata || {}, turn = turnMetadata(body);
    const session = turn.thread_id || metadata.thread_id || ctx.session || body.prompt_cache_key;
    if (!session) throw new Error('自动续接需要客户端会话标识，请发送 session-id 或 prompt_cache_key。');
    const provider = (ctx.model || body.model).split('/')[0];
    const key = digest([ctx.origin || '', ctx.key?.id || '', ctx.agent || '', ctx.protocol, provider, session]);
    const state = await loadState(path), previous = state.sessions[key];
    if (previous && (!Number.isSafeInteger(previous.rounds) || previous.rounds < 1 ||
      !Number.isSafeInteger(previous.generation) || previous.generation < 0 ||
      !Number.isSafeInteger(previous.cut) || previous.cut < 0 || typeof previous.upstreamId !== 'string')) {
      throw new Error('自动续接会话状态无效，已停止请求。');
    }
    let next = previous ? { ...previous, rounds: previous.rounds + 1 }
      : { generation: 0, rounds: 1, cut: safeCut(input, options.keepRecent), upstreamId: randomUUID() };
    if (next.rounds > options.roundLimit) next = { generation: next.generation + 1, rounds: 1,
      cut: safeCut(input, options.keepRecent), upstreamId: randomUUID() };
    if (next.cut && digest(input.slice(0, next.cut)) !== next.prefix) next.cut = safeCut(input, options.keepRecent);
    if ((!previous || next.upstreamId !== previous.upstreamId) && !next.cut && historyReplies(input) >= options.roundLimit) {
      throw new Error('当前工具链无法安全切分，请完成工具链后生成文字交接。');
    }
    next.prefix = digest(input.slice(0, next.cut));
    // Prepare and read back the document before committing a new conversation.
    // Keep this ahead of synchronous middleware that can trim the old history.
    let prepared = archiveHistory(input, next.cut);
    if (!previous || next.upstreamId !== previous.upstreamId) {
      const handoff = await prepareHandoff(prepared, { provider, generation: next.generation,
        upstreamId: next.upstreamId, stateFile: path, signal: ctx.signal });
      prepared = handoff.input;
      next.handoffFile = handoff.handoffFile;
    }
    const request = { ...body, input: prepared, prompt_cache_key: next.upstreamId,
      client_metadata: { ...metadata, 'x-codex-window-id': next.upstreamId,
        'x-codex-turn-metadata': JSON.stringify({ ...turn, thread_id: next.upstreamId }), thread_id: next.upstreamId } };
    for (const name of ['session_id', 'conversation_id']) {
      if (Object.hasOwn(request.client_metadata, name)) request.client_metadata[name] = next.upstreamId;
    }
    next.seenAt = Date.now();
    state.sessions[key] = next;
    const entries = Object.keys(state.sessions).sort((a, b) => state.sessions[b].seenAt - state.sessions[a].seenAt);
    for (const old of entries.slice(512)) delete state.sessions[old];
    ctx.signal?.throwIfAborted();
    await saveState(path, state);
    return { version: 2, generation: next.generation, rounds: next.rounds, cut: next.cut,
      upstreamId: next.upstreamId, handoffFile: next.handoffFile, request };
  }));
  queue = job.catch(() => {});
  return job;
}

export async function onRequest(body, ctx) {
  let plan;
  try {
    const options = optionsOf(ctx.options);
    if (!matches(body, ctx, options) || isCompacting(body, ctx)) return;
    if (typeof options.guardToken !== 'string' || options.guardToken.length < 32) throw new Error('请运行安装脚本生成插件内部执行凭证。');
    const result = await reserve(body, ctx);
    ({ request: body, ...plan } = result);
  } catch (error) {
    plan = { version: 2, error: error.code ? '自动续接交接文档或状态读写失败，请检查 handoffs 目录和状态文件权限。' : error.message, status: 409 };
    ctx.report?.('invalid');
  }
  if (ctx.signal?.aborted) return;
  body.client_metadata = { ...(body.client_metadata || {}), [MARKER]: JSON.stringify({ ...plan, proof: ctx.options?.guardToken }) };
  return body;
}
