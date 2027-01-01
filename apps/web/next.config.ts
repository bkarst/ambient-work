import { existsSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

// Two files at the repo root serve the web app, the worker and the dev proxy: .env (secrets, not committed)
// and config.env (everything else). A name already set is kept, so the shell wins, then .env.
for (const name of [".env", "config.env"]) {
  const file = path.resolve(process.cwd(), "../..", name);
  if (existsSync(file)) process.loadEnvFile(file);
}

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript source.
  transpilePackages: ["@ambiently/db", "@ambiently/worker"],
  // `pnpm sample` runs a second dashboard from this checkout: each needs a build folder of its own, and
  // Next writes the folder's types into the tsconfig it is given.
  ...(process.env.AMBIENT_WEB_BUILD_DIR && { distDir: process.env.AMBIENT_WEB_BUILD_DIR, typescript: { tsconfigPath: "tsconfig.sample.json" } }),
  devIndicators: { position: "bottom-right" },
};

export default nextConfig;
