import { reserve } from '../src/counter.hooks.mjs';
import { once } from 'node:events';

if (process.send) {
  const start = once(process, 'message');
  process.send('ready');
  await start;
  process.disconnect();
}

const plan = await reserve({ model: 'chat/test-model', input: [{ role: 'user', content: 'continue' }],
  prompt_cache_key: 'original-session', client_metadata: {
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'original-session' }), 'x-codex-window-id': 'window-A' } },
{ agent: 'codex', protocol: 'responses', model: 'chat/test-model', session: 'session-A',
  options: { providers: ['chat'], roundLimit: 90, keepRecent: 4 } }, process.argv[2]);
console.log(JSON.stringify({ generation: plan.generation, rounds: plan.rounds, upstreamId: plan.upstreamId }));
