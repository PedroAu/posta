// A single bounded synthetic transaction to loopback DynamoDB Local. The
// proxy can delay forwarding and then drops the successful HTTP response.
import { once } from 'node:events';
import { connect, createServer } from 'node:net';

export async function createDynamoLocalDropProxy() {
  let capture, release, dropped, rejectCapture, rejectDropped;
  const captured = new Promise((resolve, reject) => { capture = resolve; rejectCapture = reject; });
  const gate = new Promise(resolve => { release = resolve; });
  const responseDropped = new Promise((resolve, reject) => { dropped = resolve; rejectDropped = reject; });
  const sockets = new Set();
  let requests = 0;
  const server = createServer(downstream => {
    sockets.add(downstream);
    downstream.on('close', () => sockets.delete(downstream));
    downstream.on('error', () => {});
    let buffer = Buffer.alloc(0), forwarding = false;
    downstream.on('data', chunk => {
      if (forwarding) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers = buffer.subarray(0, end).toString('latin1');
      const length = /^content-length:\s*(\d+)\s*$/im.exec(headers);
      if (!length || !/^x-amz-target:\s*DynamoDB_20120810.TransactWriteItems\s*$/im.test(headers) || Number(length[1]) > 1024 * 1024) { rejectCapture(new Error('invalid proxy request')); downstream.destroy(); return; }
      if (buffer.length < end + 4 + Number(length[1])) return;
      if (buffer.length !== end + 4 + Number(length[1]) || ++requests !== 1) { rejectCapture(new Error('invalid proxy framing')); downstream.destroy(); return; }
      forwarding = true;
      capture();
      gate.then(() => {
        const upstream = connect(18000, '127.0.0.1');
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', error => { rejectDropped(error); downstream.destroy(); });
        upstream.once('connect', () => upstream.write(buffer));
        upstream.once('data', data => {
          if (!data.toString('latin1').startsWith('HTTP/1.1 200 ')) rejectDropped(new Error('transaction did not return success'));
          else dropped();
          upstream.destroy(); downstream.destroy();
        });
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return Object.freeze({ port: server.address().port, captured, release, responseDropped,
    async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } });
}
