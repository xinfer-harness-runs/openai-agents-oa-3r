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
  const server = createServer(async (req, res) => {
    // Keep at most one API payload so a copy that declined before processing
    // can be bypassed between health probes.
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 128000) return res.writeHead(413).end();
        chunks.push(chunk);
      }
    } catch {
      return res.destroy();
    }
    const body = Buffer.concat(chunks);
    const tried = new Set<string>();
    function send() {
      if (res.destroyed) return;
      const target = choose();
      if (!target || tried.has(target)) {
        res.writeHead(503).end();
        return;
      }
      tried.add(target);
      const [host, port] = target.split(":");
      const upstream = request(
        { host, port, path: req.url, method: req.method, headers: req.headers },
        (reply) => {
          if (
            reply.statusCode === 503 &&
            reply.headers["x-guandan-draining"] === "1"
          ) {
            reply.resume();
            available = available.filter((a) => a !== target);
            send();
            return;
          }
          res.writeHead(reply.statusCode!, reply.headers);
          reply.on("error", () => res.destroy());
          reply.pipe(res);
        },
      );
      if (req.method === "GET")
        upstream.setTimeout(1500, () => upstream.destroy());
      upstream.on("error", (err: NodeJS.ErrnoException) => {
        if (res.headersSent) return res.destroy();
        // An ambiguous POST failure may already have committed.
        if (req.method === "GET" || err.code === "ECONNREFUSED") return send();
        res.writeHead(503).end();
      });
      res.once("close", () => upstream.destroy());
      upstream.end(body);
    }
    send();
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
