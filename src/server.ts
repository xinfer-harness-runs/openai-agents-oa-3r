import type { AddressInfo } from "node:net";
import { createApp } from "./app.js";
import { Store } from "./store.js";
import { networkInterfaces } from "node:os";
const port = Number(process.env.PORT ?? 3000);
const ip = Object.values(networkInterfaces())
  .flat()
  .find((n) => n?.family === "IPv4" && !n.internal)?.address;
const store = new Store(
  undefined,
  undefined,
  process.env.CONTAINER_NETWORK === "1" ? ip + ":" + port : undefined,
);
const server = await createApp(
  process.env.TEST_MODE === "1",
  process.env.BUILD_LABEL,
  store,
);
server.listen(port, async () => {
  if (!port) {
    const assigned = (server.address() as AddressInfo).port;
    await store.advertise(assigned);
    process.send?.(assigned);
  }
});
let draining = false;
function stop() {
  if (draining) return;
  draining = true;
  setTimeout(() => process.exit(1), 9500).unref();
  void server.shutdown(1000).then(() => process.exit(0));
}
process.on("SIGTERM", stop);
process.on("disconnect", stop);
