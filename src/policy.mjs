export const MARKER = 'x-magpie-chat-autonew';

export function optionsOf(raw = {}) {
  const providers = raw.providers ?? ['chat', 'xingchiapi', 'omni-gpt'];
  const roundLimit = raw.roundLimit ?? 90;
  const keepRecent = raw.keepRecent ?? 4;
  if (!Array.isArray(providers) || !providers.length || !providers.every(id => typeof id === 'string' && /^[a-z0-9_-]+$/i.test(id))) {
    throw new Error('providers 必须是供应商 ID 列表。');
  }
  if (!Number.isSafeInteger(roundLimit) || roundLimit < 2 || roundLimit >= 100) {
    throw new Error('roundLimit 必须为 2 到 99，默认 90。');
  }
  if (!Number.isSafeInteger(keepRecent) || keepRecent < 1 || keepRecent >= roundLimit) {
    throw new Error('keepRecent 必须为正整数且小于 roundLimit。');
  }
  return { enabled: raw.enabled !== false, providers, roundLimit, keepRecent, guardToken: raw.guardToken };
}

export function matches(body, ctx, options) {
  return options.enabled && ctx.protocol === 'responses' &&
    options.providers.some(id => (ctx.model || body.model || '').startsWith(`${id}/`));
}

export function turnMetadata(body) {
  const value = body.client_metadata?.['x-codex-turn-metadata'];
  if (typeof value !== 'string') return {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

export function isCompacting(body, ctx) {
  return (ctx.path || '').endsWith('/compact') || turnMetadata(body).request_kind === 'compaction' ||
    Array.isArray(body.input) && body.input.some(item => item?.type === 'compaction_trigger');
}
