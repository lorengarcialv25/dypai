// 127.0.0.1:$LOOPBACK_FORWARD_PORT -> $LOOPBACK_FORWARD_TARGET (default caddy:same port).
// Plain TCP pipe; see start.sh for why it exists.
import net from "node:net";

const port = Number(process.env.LOOPBACK_FORWARD_PORT);
const [host, targetPort] = (process.env.LOOPBACK_FORWARD_TARGET || `caddy:${port}`).split(":");

net
  .createServer((client) => {
    const upstream = net.connect(Number(targetPort), host);
    client.pipe(upstream).pipe(client);
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on("error", close);
    upstream.on("error", close);
  })
  .listen(port, "127.0.0.1", () => console.log(`[selfhost] loopback :${port} -> ${host}:${targetPort}`));
