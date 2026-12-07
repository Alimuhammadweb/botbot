import { config as loadEnv } from "dotenv";
import { defineConfig } from "prisma/config";

// Local convenience only: on Vercel the variables come from the project settings.
loadEnv({ path: ".env.local", quiet: true });
loadEnv({ path: ".env", quiet: true });

// Migrations should use the DIRECT (non-pooled) connection when one is provided.
// The running application always uses DATABASE_URL (pooled) through the pg adapter.
const url = process.env.DIRECT_URL || process.env.DATABASE_URL || "postgresql://placeholder:placeholder@localhost:5432/placeholder";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url },
});
