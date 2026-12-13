import { createServer, request } from "node:http";
import type { Duplex } from "node:stream";
import { resolve4 } from "node:dns/promises";
import { tunnel } from "./tunnel.js";

export async function proxy(local?: string[]) {
  let available: string[] = [];
  const connections = new Map<Duplex, string>();
  async function refresh() {
    const addresses =
      local ??
      (await resolve4("server").catch(() => [])).map((ip) => ip + ":3000");
    const healthy = await Promise.all(
      addresses.map(async (address) => {
        try {
          const res = await fetch("http://" + address + "/health", {
            signal: AbortSignal.timeout(900),
          });
          await res.arrayBuffer();
          return res.ok;
        } catch {
          return false;
        }
      }),
    );
    available = addresses.filter((_, i) => healthy[i]);
    for (const [socket, target] of connections)
      if (!available.includes(target)) socket.destroy();
  }
  await refresh();
  let checking = false;
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    void refresh().finally(() => (checking = false));
  }, 500);
  let index = 0;
  const choose = () => available[index++ % available.length];
  const server = createServer((req, res) => {
    const target = choose();
    if (!target) {
      res.writeHead(503).end();
      return;
    }
    const [host, port] = target.split(":");
    const upstream = request(
      { host, port, path: req.url, method: req.method, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode!, reply.headers);
        reply.on("error", () => res.destroy());
        reply.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, client, head) => {
    const target = choose();
    if (!target) return client.destroy();
    connections.set(client, target);
    client.once("close", () => connections.delete(client));
    tunnel(target, req, client, head);
  });
  server.on("close", () => clearInterval(timer));
  return server;
}
if (process.env.DOCKER_PROXY === "1") (await proxy()).listen(8080);
