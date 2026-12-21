import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
  // Only needed for `drizzle-kit migrate`; `generate` works offline.
  dbCredentials: { url: process.env.DATABASE_URL ?? "postgres://localhost/adjacent" },
});
