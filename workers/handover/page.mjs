import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const html = readFileSync(process.argv[2]);
createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/' || req.headers.host !== '127.0.0.1:18180') {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" });
  res.end(html);
}).listen(18180, '127.0.0.1');
