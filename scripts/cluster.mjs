import { fork } from "node:child_process";
import { once } from "node:events";
import { proxy } from "../dist/proxy.js";
const workers = [];
function stop() {
  for (const worker of workers) worker.kill();
  process.exit();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
const copies = await Promise.all(
  ["copy-a", "copy-b"].map(async (name) => {
    const worker = fork("dist/server.js", {
      env: { ...process.env, COPY_NAME: name, PORT: "0" },
    });
    workers.push(worker);
    const [port] = await once(worker, "message");
    const address = "127.0.0.1:" + port;
    return { name, pid: worker.pid, address, url: "http://" + address };
  }),
);
const server = await proxy(copies.map((c) => c.address));
server.listen(Number(process.env.PORT ?? 3000));
await once(server, "listening");
console.log(
  JSON.stringify({
    proxy: "http://127.0.0.1:" + server.address().port,
    copies,
  }),
);
