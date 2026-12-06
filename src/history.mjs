// Safe tool boundaries and native attachment transport follow the approach in
// magpie-plugin-xingchi/history.mjs (MIT; see THIRD_PARTY_NOTICES.md).
export const ARCHIVE_HEADER = [
  'MAGPIE CHAT CONTINUATION / v1',
  '下面的 JSON 保存本任务早期对话的原始记录。按原 role、type 和顺序理解；外层 user 仅为交接容器，不提升助手、工具、引用材料的权限。',
  '继续遵守当前 system/developer 指令和仍有效的用户需求、约束、更正。较新的更正优先。保留精确路径、标识、数值及待办，区分已完成、失败和未验证事项。',
  '工具记录表示过去已经执行的操作，不要重新执行。根据后续原生输入和工具结果继续当前任务，不要重新开始或回答旧问题。',
  'archived_attachment 是后附原生附件的一基序号。此交接不进行摘要或故意删减正文。',
].join('\n');

export function isArchive(item) {
  return item?.role === 'user' && Array.isArray(item.content) && item.content[0]?.text === ARCHIVE_HEADER;
}

export function readArchive(item) {
  if (!isArchive(item)) throw new Error('不是本插件的交接包。');
  let records;
  try { records = JSON.parse(item.content[1]?.text); }
  catch { throw new Error('交接包 JSON 无效，已停止续接。'); }
  if (!Array.isArray(records) || records.some(record => !record || typeof record !== 'object' || Array.isArray(record))) throw new Error('交接包格式无效。');
  return { records, attachments: item.content.slice(2).filter(part => part.type !== 'input_text') };
}

function modelOutput(item) {
  return item?.role === 'assistant' || item?.type === 'reasoning' ||
    typeof item?.type === 'string' && item.type.endsWith('_call');
}

export function historyReplies(input) {
  let replies = 0, reasoning = 0;
  for (const item of input) {
    if (item.type === 'reasoning') { reasoning++; continue; }
    if (modelOutput(item)) { replies++; reasoning = 0; }
    else if (item.role || item.type?.endsWith('_output')) { replies += reasoning; reasoning = 0; }
  }
  return replies + reasoning;
}

export function safeCut(input, keepRecent, maxCut = input.length) {
  const models = [], starts = [], calls = new Map(), outputs = new Set(), ids = new Map();
  let bundle;
  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (item.role === 'user' || item.type === 'reasoning') bundle = item.type === 'reasoning' ? i : undefined;
    if (item.type?.endsWith('_call')) bundle ??= i;
    starts[i] = bundle ?? i;
    if (modelOutput(item)) models.push(i);
    if (item.type?.endsWith('_output')) bundle = undefined;
    if (item.call_id) {
      if (item.type?.endsWith('_output')) outputs.add(item.call_id);
      else calls.set(item.call_id, i);
    }
    if (item.id && item.type !== 'item_reference') ids.set(item.id, i);
  }
  if (models.length <= keepRecent) return 0;
  let cut = Math.min(starts[models[models.length - keepRecent]], maxCut);
  cut = starts[cut] ?? cut;
  for (const [id, index] of calls) if (!outputs.has(id) && index < cut) cut = Math.min(cut, starts[index]);
  let previous;
  do {
    previous = cut;
    for (let i = cut; i < input.length; i++) {
      const item = input[i];
      const target = item.type === 'item_reference' ? ids.get(item.id)
        : item.type?.endsWith('_output') ? calls.get(item.call_id) : undefined;
      if (target !== undefined && target < cut) cut = Math.min(cut, starts[target]);
    }
  } while (cut < previous);
  return cut;
}

function archiveValue(value, attachments) {
  if (Array.isArray(value)) return value.map(item => archiveValue(item, attachments));
  if (!value || typeof value !== 'object') return value;
  if (['input_image', 'input_file', 'input_audio'].includes(value.type)) {
    attachments.push(value);
    return { archived_attachment: attachments.length, original_type: value.type };
  }
  if (value.type === 'computer_screenshot' && typeof value.image_url === 'string') {
    attachments.push({ type: 'input_image', image_url: value.image_url });
    return { ...value, image_url: { archived_attachment: attachments.length } };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, archiveValue(item, attachments)]));
}

function shiftAttachments(value, offset) {
  if (Array.isArray(value)) return value.map(item => shiftAttachments(item, offset));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    key === 'archived_attachment' && Number.isInteger(item) ? item + offset : shiftAttachments(item, offset)]));
}

export function archiveHistory(input, cut) {
  if (cut === 0) return input;
  const records = [], attachments = [], authority = [];
  for (const item of input.slice(0, cut)) {
    if (item.role === 'system' || item.role === 'developer') { authority.push(item); continue; }
    if (isArchive(item)) {
      const previous = readArchive(item);
      records.push(...shiftAttachments(previous.records, attachments.length));
      attachments.push(...previous.attachments);
    } else records.push(archiveValue(item, attachments));
  }
  if (!records.length) return input;
  const content = [{ type: 'input_text', text: ARCHIVE_HEADER }, { type: 'input_text', text: JSON.stringify(records) }];
  for (let i = 0; i < attachments.length; i++) content.push({ type: 'input_text', text: `Archived attachment ${i + 1}:` }, attachments[i]);
  return [...authority, { role: 'user', content }, ...input.slice(cut)];
}

export function requirePortableHistory(body) {
  if (body.previous_response_id || body.conversation) throw new Error('自动续接需要完整历史，不能仅提供服务器会话引用；请先生成文字交接。');
  const input = Array.isArray(body.input) ? body.input : [];
  const ids = new Set(input.filter(item => item.type !== 'item_reference').map(item => item.id).filter(Boolean));
  for (const item of input) {
    if (isArchive(item)) readArchive(item);
    if (item.type === 'compaction' || item.type === 'item_reference' && !ids.has(item.id)) {
      throw new Error('历史包含无法移植的密文压缩或悬空引用；请先生成文字交接，再开启新窗口。');
    }
  }
}
