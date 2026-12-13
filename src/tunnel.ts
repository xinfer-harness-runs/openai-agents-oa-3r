import { request, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

// Preserve WebSocket framing (including ping, pong and close codes) end to end.
export function tunnel(
  address: string,
  req: IncomingMessage,
  client: Duplex,
  head: Buffer,
) {
  const [host, port] = address.split(":");
  const upstream = request({
    host,
    port,
    path: req.url,
    headers: req.headers,
    agent: false,
  });
  const abort = () => client.destroy();
  client.on("error", abort);
  client.once("close", () => upstream.destroy());
  upstream.on("error", abort);
  upstream.on("response", (res) => {
    res.destroy();
    abort();
  });
  upstream.setTimeout(5000, () => upstream.destroy());
  upstream.on("upgrade", (res, peer, extra) => {
    peer.setTimeout(0);
    peer.on("error", abort);
    peer.once("close", abort);
    client.once("close", () => peer.destroy());
    if (client.destroyed) return peer.destroy();
    client.write("HTTP/1.1 101 Switching Protocols\r\n");
    for (let i = 0; i < res.rawHeaders.length; i += 2)
      client.write(res.rawHeaders[i] + ": " + res.rawHeaders[i + 1] + "\r\n");
    client.write("\r\n");
    if (extra.length) client.write(extra);
    if (head.length) peer.write(head);
    client.pipe(peer).pipe(client);
  });
  upstream.end();
}
