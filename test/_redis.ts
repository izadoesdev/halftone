import { RedisClient } from "bun";
import { REDIS_BIN } from "./_platform";

async function answers(url: string): Promise<boolean> {
  const client = new RedisClient(url, { autoReconnect: false });
  try {
    await client.connect();
    return (await client.send("PING", [])) === "PONG";
  } catch {
    return false;
  } finally {
    client.close();
  }
}

/** A Redis that one test alone can stop and start. */
export async function startOwnRedis() {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  const url = `redis://127.0.0.1:${port}`;
  let running: Bun.Subprocess | undefined;
  const start = async () => {
    running = Bun.spawn([REDIS_BIN!, "--port", String(port), "--save", "", "--appendonly", "no"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    while (!(await answers(url))) await Bun.sleep(20);
  };
  const stop = async () => {
    running?.kill();
    await running?.exited;
  };
  await start();
  return { url, start, stop };
}

/** Writes all of it, also what the socket has no room for at once. */
function pourInto() {
  let waiting = new Uint8Array();
  const drain = (socket: Bun.Socket<any>) => {
    if (waiting.length) waiting = waiting.slice(Math.max(0, socket.write(waiting)));
  };
  const pour = (socket: Bun.Socket<any>, bytes: Uint8Array) => {
    waiting = Buffer.concat([waiting, bytes]);
    drain(socket);
  };
  return { drain, pour };
}

/**
 * A way to Redis whose open connections go silent after `cut()`, without either end hearing of it. New ones work. With
 * "answers" only what Redis says is lost, and with "listening" only the connections that are subscribed to something. `shut()` ends them all, and takes no new ones until `shut(false)`.
 */
export function openCable(redisUrl: string) {
  type Ends = { up: Promise<Bun.Socket>; toRedis: ReturnType<typeof pourInto>; back: ReturnType<typeof pourInto> };
  const { hostname, port } = new URL(redisUrl);
  const open = new Set<Bun.Socket<Ends>>();
  const silent = new Set<unknown>();
  const unanswered = new Set<unknown>();
  const listening = new Set<unknown>();
  let isShut = false;
  const cable = Bun.listen<Ends>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        if (isShut) return void socket.end();
        open.add(socket);
        const [toRedis, back] = [pourInto(), pourInto()];
        const data = (_: unknown, bytes: Uint8Array) => void (unanswered.has(socket) || back.pour(socket, bytes));
        const up = Bun.connect({ hostname, port: Number(port), socket: { data, drain: toRedis.drain } });
        socket.data = { up, toRedis, back };
      },
      async data(socket, bytes) {
        const copy = bytes.slice();
        if (/subscribe/i.test(copy.toString())) listening.add(socket);
        const up = await socket.data.up;
        if (!silent.has(socket)) socket.data.toRedis.pour(up, copy);
      },
      drain: (socket) => socket.data.back.drain(socket),
      close(socket) {
        open.delete(socket);
        void socket.data?.up.then((up) => up.end());
      },
    },
  });
  return {
    url: `redis://127.0.0.1:${cable.port}`,
    cut(what: "all" | "answers" | "listening" = "all") {
      for (const socket of open) {
        if (what === "listening" && !listening.has(socket)) continue;
        unanswered.add(socket);
        if (what === "all") silent.add(socket);
      }
    },
    shut(value: boolean) {
      isShut = value;
      if (isShut) for (const socket of open) socket.end();
    },
    [Symbol.dispose]: () => cable.stop(true),
  };
}
