import http from "node:http";
import { expect, it, vi } from "vitest";
import { listenHttp } from "../src/util/http-listen.js";

const host = "127.0.0.1";
const blocked = { address: host, family: "IPv4", port: 6000 };
const close = (server: http.Server) => new Promise<void>(resolve => server.close(() => resolve()));

it("rebinds an unusable automatic HTTP port before advertising a real, reachable listener", async () => {
  const server = http.createServer((_, res) => res.end("ready"));
  const listen = vi.spyOn(server, "listen");
  vi.spyOn(server, "address").mockReturnValueOnce(blocked);
  try {
    const port = await listenHttp(server, host, 0);
    expect(listen.mock.calls.length).toBeGreaterThan(1);
    expect(port).not.toBe(blocked.port);
    expect(await (await fetch(`http://${host}:${port}/`)).text()).toBe("ready");
  } finally { await close(server); }
});

it("does not change or silently retry an occupied fixed port", async () => {
  const owner = http.createServer(), other = http.createServer();
  const listen = vi.spyOn(other, "listen");
  try {
    const port = await listenHttp(owner, host, 0);
    await expect(listenHttp(other, host, port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(listen).toHaveBeenCalledOnce();
  } finally { await close(owner); }
});
