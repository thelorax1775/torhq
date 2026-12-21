import os from "node:os";
import type { FastifyInstance } from "fastify";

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
