import { test, expect } from "vitest";
import { proxy } from "../../src/proxy";
import { once } from "node:events";
import { createServer, type Server } from "node:http";

test("between probes, a draining replica can decline a POST before acceptance without losing the request", async () => {
  let draining = false,
    accepted = 0;
  const servers: Server[] = [];
  async function listen(server: Server) {
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "127.0.0.1:" + server.address().port;
  }
  try {
    const a = await listen(
      createServer((req, res) => {
        if (draining) res.writeHead(503, { "x-guandan-draining": "1" });
        res.end();
      }),
    );
    const b = await listen(
      createServer(async (req, res) => {
        if (req.method === "POST") {
          accepted++;
          let body = "";
          for await (const chunk of req) body += chunk;
          return res.end(body);
        }
        res.end();
      }),
    );
    const base = "http://" + (await listen(await proxy([a, b])));
    draining = true;
    const reply = await fetch(base + "/api/signup", {
      method: "POST",
      body: "hello",
    });
    expect(reply.status).toBe(200);
    expect(await reply.text()).toBe("hello");
    expect(accepted).toBe(1);
  } finally {
    for (const server of servers.reverse()) server.close();
  }
});
