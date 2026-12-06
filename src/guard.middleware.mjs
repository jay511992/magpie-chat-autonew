import { MARKER, isCompacting, matches, optionsOf, turnMetadata } from './policy.mjs';

export function onRequest(body, ctx) {
  let options;
  try { options = optionsOf(ctx.options); }
  catch (error) { ctx.reject(400, error.message); return; }
  if (!matches(body, ctx, options) || isCompacting(body, ctx)) return;
  let plan;
  try { plan = JSON.parse(body.client_metadata?.[MARKER]); } catch { /* Missing hook is rejected below. */ }
  if (body.client_metadata) delete body.client_metadata[MARKER];
  if (typeof options.guardToken !== 'string' || options.guardToken.length < 32 ||
    plan?.proof !== options.guardToken || plan?.version !== 2 || !plan.error &&
    (!Number.isSafeInteger(plan.rounds) || plan.rounds < 1 || plan.rounds > options.roundLimit ||
      !Number.isSafeInteger(plan.generation) || plan.generation < 0 || !Number.isSafeInteger(plan.cut) || plan.cut < 0 ||
      plan.rounds === 1 && (typeof plan.handoffFile !== 'string' || !plan.handoffFile.endsWith('.md')) ||
      !/^[a-f0-9-]{36}$/i.test(plan.upstreamId))) {
    ctx.reject(503, '自动新会话的计数 hook 未就绪，已停止目标请求；请检查插件加载状态。');
    return;
  }
  if (plan.error) { ctx.reject(plan.status || 409, plan.error); return; }
  if (body.prompt_cache_key !== plan.upstreamId || turnMetadata(body).thread_id !== plan.upstreamId ||
    body.client_metadata?.['x-codex-window-id'] !== plan.upstreamId || body.client_metadata?.thread_id !== plan.upstreamId) {
    ctx.reject(409, '自动新会话的供应商身份被其他插件改写，已停止请求。');
    return;
  }
  return body;
}
