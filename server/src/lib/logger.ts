import pino from "pino";

export function loggerOptions(level: string): pino.LoggerOptions {
  return {
    level,
    base: { app: "torhq" },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: ["req.headers.cookie", "req.headers.authorization", "*.apiKey", "*.password", "*.secret"],
      censor: "[redacted]",
    },
  };
}
