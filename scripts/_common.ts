import { config } from "dotenv";

// Local convenience: .env.local then .env. On Vercel/CI the variables are already in the environment.
config({ path: ".env.local", quiet: true });
config({ path: ".env", quiet: true });

export const flag = (name: string): boolean => process.argv.includes(`--${name}`);

export function fail(message: string): never {
  console.error(`✖ ${message}`);
  process.exit(1);
}
