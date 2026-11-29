import os from "node:os";
import type { FastifyInstance } from "fastify";

/**
 * Start listening. Fastify 5 calls `os.networkInterfaces()` when bound to
 * 0.0.0.0 just to log the addresses. Under a systemd unit whose
 * RestrictAddressFamilies lacks AF_NETLINK (every install made before that was
 * added) the call throws ERR_SYSTEM_ERROR (errno 97) inside the 'listening'
 * handler, which crashes the process. The addresses are only logged, so for the
 * duration of listen() a failing call returns {} and is reported once.
 */
export async function startListening(
  app: FastifyInstance,
  host: string,
  port: number,
): Promise<string> {
  const original = os.networkInterfaces;
  let warned = false;
  os.networkInterfaces = ((...args: Parameters<typeof original>) => {
    try {
      return original.apply(os, args);
    } catch (err) {
      if (!warned) {
        warned = true;
        app.log.warn(
          { err },
          "Could not read the machine's network interfaces (the service sandbox probably blocks AF_NETLINK, so the listen addresses will not be logged). TorHQ is running normally; add AF_NETLINK to RestrictAddressFamilies in torhq.service to silence this.",
        );
      }
      return {};
    }
  }) as typeof original;
  try {
    return await app.listen({ host, port });
  } finally {
    os.networkInterfaces = original;
  }
}
