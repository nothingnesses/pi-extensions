import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const url = 'http://127.0.0.1:18180/';
const title = 'Guest handover rehearsal';
const cdp = 'http://127.0.0.1:9222';
const [phase, expectedVisit] = process.argv.slice(2);

function check(condition, message) {
  if (!condition) throw Error(message);
}

function checkIdle() {
  const sockets = ['/proc/net/tcp', '/proc/net/tcp6'].filter(existsSync).flatMap(file =>
    readFileSync(file, 'utf8').trim().split('\n').slice(1).map(line => line.trim().split(/\s+/)));
  const listeners = sockets.filter(row => row[3] === '0A').map(row => row[1]);
  check(listeners.includes('0100007F:2406') && listeners.includes('0100007F:4704') && listeners.every(a => a.startsWith('0100007F:')), 'Unexpected guest listeners.');
  check(!sockets.some(r => r[3] === '01' && [r[1], r[2]].some(a => a.endsWith(':2406'))), 'A browser debug client is still attached.');
}

async function browser() {
  if (phase === 'prepare') {
    for (let i = 0; i < 80; i++) {
      if (await fetch(cdp + '/json/version', {signal: AbortSignal.timeout(500)}).then(r => r.ok, () => false)) break;
      await delay(150);
    }
  }
  const child = spawn('/bin/playwright-mcp', ['--cdp-endpoint', cdp, '--output-dir', '/workspace/mcp-out'], {stdio:['pipe', 'pipe', 'ignore']});
  const exited = once(child, 'exit');
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity})[Symbol.asyncIterator]();
  let seq = 0;
  const send = message => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n');
  async function rpc(method, params) {
    const id = ++seq;
    send({id, method, params});
    for (;;) {
      const {done, value} = await lines.next();
      if (done) throw Error('Guest Playwright disconnected.');
      const reply = JSON.parse(value);
      if (reply.id !== id) continue;
      check(!reply.error, 'Guest Playwright request failed.');
      return reply.result;
    }
  }
  try {
    await rpc('initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'dummy-handover', version:'1'}});
    send({method:'notifications/initialized', params:{}});
    const {tools} = await rpc('tools/list', {});
    async function call(name, args) {
      check(tools.some(tool => tool.name === name), `Missing guest tool: ${name}`);
      const reply = await rpc('tools/call', {name, arguments:args});
      check(!reply.isError, `Guest ${name} failed.`);
      return reply.content.map(item => item.text ?? '').join('\n');
    }
    async function sameTab() {
      const tabs = (await call('browser_tabs', {action:'list'})).split('\n').filter(line => /^- \d+:/.test(line));
      return tabs.length === 1 && tabs[0] === `- 0: (current) [${title}](${url})`;
    }
    if (phase === 'prepare') {
      for (let i = 0; i < 15 && !await sameTab(); i++) await delay(150);
    }
    check(await sameTab(), 'The expected dummy form is not the only open tab.');
    async function facts() {
      const text = await call('browser_evaluate', {function:`() => ({url:location.href, title:document.title, visit:document.documentElement.dataset.visit, empty:document.getElementById('worker')?.value === '', prepared:document.getElementById('worker')?.value === 'amber', blank:document.getElementById('human')?.value === '', hasWord:/^[a-zA-Z]{1,24}$/.test(document.getElementById('human')?.value ?? '')})`});
      const match = text.match(/### Result\s*(\{[\s\S]*?\})\s*(?:###|$)/);
      check(match, 'Guest Playwright did not return form facts.');
      const data = JSON.parse(match[1]);
      check(data.url === url && data.title === title && /^[a-f0-9-]{36}$/.test(data.visit), 'Unexpected dummy page.');
      return data;
    }
    const before = await facts();
    if (phase === 'prepare') {
      check(before.empty && before.blank, 'The dummy form is not empty.');
      const snap = await call('browser_snapshot', {});
      const worker = snap.match(/textbox "Worker field" \[ref=(e\d+)\]/);
      check(worker && snap.includes('textbox "Your word"'), 'The dummy form fields are missing.');
      await call('browser_type', {element:'Worker field', target:worker[1], text:'amber', submit:false});
      const after = await facts();
      check(after.visit === before.visit && after.prepared && after.blank, 'The dummy form was not prepared.');
      return {visit:before.visit};
    }
    check(before.visit === expectedVisit, 'The form was reloaded or replaced. No receipt was issued.');
    check(before.prepared && before.hasWord, 'The worker field changed or the second field does not contain a test word.');
    await call('browser_close', {});
    return {samePage:true, workerUnchanged:true, hasWord:true};
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
}

try {
  assert(['prepare', 'finish', 'idle'].includes(phase));
  check(process.getuid() === 1000 && !existsSync('/nix/var/nix/daemon-socket/socket') && !process.env.SSH_AUTH_SOCK, 'Unexpected guest environment.');
  if (phase === 'idle') checkIdle();
  else console.log(JSON.stringify(await browser()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
