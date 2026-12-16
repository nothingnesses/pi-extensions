import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { writeFile, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const text = m => typeof m.content === 'string' ? m.content : m.content.map(p => p.text ?? '').join('');
const receipt = (m, i) => `Offline receipt ${i + 1}: ${createHash('sha256').update(text(m)).digest('hex').slice(0, 10)}`;

// Only the fixed write tool and path participate in this test. The fixture cannot execute prompt text.
createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 512 * 1024) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const users = messages.filter(m => m.role === 'user');
    const lines = users.map(receipt);
    const last = messages.at(-1);
    const request = last.role === 'user';
    if (request && text(last) === 'Timed fixture step') {
      await writeFile('/workspace/.fixture-busy', 'active\n');
      try { await delay(12000); } finally { await unlink('/workspace/.fixture-busy'); }
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
      id: 'offline', model: 'fixture', object: 'chat.completion.chunk', created: 0,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    if (request) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: `save${lines.length}`, type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ path: '/workspace/result.md', content: lines.join('\n') + '\n' }) } }] }, null);
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: lines.at(-1) }, null);
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
}).listen(18181, '127.0.0.1');
