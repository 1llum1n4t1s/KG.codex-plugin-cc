import { fileURLToPath } from "node:url";

const BUN_CONFIG = fileURLToPath(new URL("../../config/bunfig.toml", import.meta.url));

export function bunArguments(...rest) {
  return [`--config=${BUN_CONFIG}`, "--no-env-file", ...rest];
}
