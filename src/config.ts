import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { AppConfig } from "./types.js";

// CONFIG_PATH, else ./config.example.yaml, else the copy shipped with the package
// (one level up from src/, two from dist/src/).
function configPath(): string {
  if (process.env.CONFIG_PATH) return process.env.CONFIG_PATH;
  const name = "config.example.yaml";
  const found = [".", path.join(__dirname, ".."), path.join(__dirname, "..", "..")].map((d) => path.join(d, name)).find((p) => fs.existsSync(p));
  return found ?? name;
}

export function loadConfig(): AppConfig {
  const raw = fs.readFileSync(configPath(), "utf8");
  const cfg = YAML.parse(raw) as AppConfig;
  const port = Number(process.env.PORT || cfg.server?.port || 4000);
  cfg.server.port = port;
  return cfg;
}
