import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; if (error.code === 'EPERM') return true; throw error; }
}

async function reclaimDeadLock(path) {
  let owner;
  try { owner = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !/^[a-z0-9-]{1,64}$/i.test(owner.token) || alive(owner.pid)) return;
  // Only one reclaimer may inspect and remove this dead owner's lock. A
  // contender rechecks the token, so it cannot remove a replacement lock.
  const recoveryPath = `${path}.${owner.token}.reclaim`;
  let recovery;
  try { recovery = await open(recoveryPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try {
    let current;
    try { current = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
    if (current.token === owner.token && current.pid === owner.pid && !alive(current.pid)) await unlink(path);
  } finally {
    await recovery.close();
    await unlink(recoveryPath);
  }
}

export async function withStateLock(path, signal, action) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`, token = randomUUID(), deadline = Date.now() + 3000;
  let lock;
  while (!lock) {
    signal?.throwIfAborted();
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      // Windows can report EPERM while the previous owner's closed lock is
      // pending deletion. Keep this retry confined to the lock acquisition.
      if (error.code !== 'EEXIST' && !(process.platform === 'win32' && error.code === 'EPERM')) throw error;
      await reclaimDeadLock(lockPath);
      if (Date.now() >= deadline) throw new Error('自动续接状态锁忙或损坏，已停止请求；请检查 state.json.lock 的所属进程。');
      await setTimeout(15, undefined, { signal });
    }
  }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, token }), 'utf8');
    signal?.throwIfAborted();
    return await action();
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

export async function loadState(path) {
  let state;
  try { state = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { version: 2, sessions: {} }; }
  if (state.version === 1 && state.windows && typeof state.windows === 'object' && !Array.isArray(state.windows)) {
    return { version: 2, sessions: {}, legacyWindows: state.windows };
  }
  if (state.version !== 2 || !state.sessions || typeof state.sessions !== 'object' || Array.isArray(state.sessions)) {
    throw new Error('自动续接状态格式无效，请检查状态文件。');
  }
  return state;
}

export async function saveState(path, state) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(cleanup => { if (cleanup.code !== 'ENOENT') throw cleanup; });
    throw error;
  }
}
