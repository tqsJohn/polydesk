// 可切断连接的本机 TCP 代理，用来模拟客户端断线。用法：node proxy.mjs <监听端口> <目标端口> [断开毫秒，默认 5000]
// 收到 SIGUSR1 时切断全部连接，并在该时长内拒绝新连接；SIGTERM 结束。
import net from "node:net";

const HOST = "127.0.0.1";
const [listenPort, targetPort, dropMs = 5000] = process.argv.slice(2).map(Number);
const isPort = (port) => Number.isInteger(port) && port > 0 && port < 65536;
if (!isPort(listenPort) || !isPort(targetPort) || !(dropMs > 0)) {
  console.error("用法：node proxy.mjs <监听端口> <目标端口> [断开毫秒]");
  process.exit(2);
}
if (listenPort === 6767 || targetPort === 6767) {
  console.error("拒绝使用日常 daemon 的端口 6767");
  process.exit(2);
}

const sockets = new Set();
let server;
let reopen;
const log = (message) => console.log(`${new Date().toISOString()} ${message}`);

function listen() {
  server = net.createServer((client) => {
    const upstream = net.connect(targetPort, HOST);
    const close = () => {
      for (const socket of [client, upstream]) {
        sockets.delete(socket);
        socket.destroy();
      }
    };
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", close).on("close", close);
    }
    client.pipe(upstream).pipe(client);
  });
  server.listen(listenPort, HOST, () => log(`监听 ${listenPort}，转发到 ${targetPort}`));
}

/** 停止监听，新连接因此被拒绝。 */
function drop() {
  const count = sockets.size / 2;
  server.close();
  for (const socket of sockets) socket.destroy();
  return count;
}

process.on("SIGUSR1", () => {
  if (reopen) return;
  log(`切断 ${drop()} 个连接，${dropMs} 毫秒内拒绝新连接`);
  reopen = setTimeout(() => {
    reopen = undefined;
    listen();
  }, dropMs);
});
process.on("SIGTERM", () => {
  clearTimeout(reopen);
  drop();
});

listen();
