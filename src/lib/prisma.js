// src/lib/prisma.js
// Prisma client singleton — prevents exhausting DB connections in development
// (Next.js hot-reload creates new module instances; the global guard reuses one)

// AWS Amplify workaround: Lambda runtime doesn't inject server-side env vars.
// Load from .env.production (written during amplify.yml build step) as fallback.
import { config as dotenvConfig } from "dotenv";
dotenvConfig({ path: ".next/.env.production", quiet: true });
dotenvConfig({ path: ".env.production", quiet: true });

import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis;

// Serverless connection-pool cap: every Lambda container opens its own pool,
// and the default size (cpus*2+1) multiplies across concurrent containers
// until MySQL hits ERROR 1040 "too many connections" — observed in prod as
// intermittent 500s on /api/v1/leads. Capping to 2 per container bounds total
// connections by live containers; queries queue within a container instead.
function pooledUrl() {
  const url = process.env.DATABASE_URL || "";
  if (!url || url.includes("connection_limit=")) return url;
  return url + (url.includes("?") ? "&" : "?") + "connection_limit=2&pool_timeout=20";
}

const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: ["warn", "error"],
    datasources: { db: { url: pooledUrl() } },
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export { prisma };
export default prisma;
