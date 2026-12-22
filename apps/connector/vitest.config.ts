import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two projects. `worker` runs inside the Workers runtime and covers the HTTP
// and protocol layer. `node` covers the tools and their SQL against PGlite,
// which does not run inside the Workers runtime.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // The AI binding only exists remotely. Tests never call it: the runtime is replaced.
            remoteBindings: false,
            // Stand-ins for the secrets that `wrangler secret put` sets in real environments.
            miniflare: {
              bindings: {
                GOOGLE_CLIENT_ID: "test-google-client-id",
                GOOGLE_CLIENT_SECRET: "test-google-client-secret",
                CONSENT_SECRET: "test-consent-secret-0123456789abcdef0123456789",
              },
            },
          }),
        ],
        test: { name: "worker", include: ["test/worker/**/*.test.ts"] },
      },
      {
        test: {
          name: "node",
          environment: "node",
          include: ["test/node/**/*.test.ts"],
          testTimeout: 20_000,
        },
      },
    ],
  },
});
