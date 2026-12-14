/**
 * Stand-in for `@raycast/api` in the Azure export CLI bundle: preferences come from config.json
 * (next to the bundled script) and environment variables instead of Raycast.
 */
import fs from "fs";
import os from "os";
import path from "path";

export interface CliConfig {
  instance?: string;
  token?: string;
  ignoreCerts?: boolean;
  caCert?: string;
  outputDir?: string;
  areaPath?: string;
  iterationPath?: string;
  defaultTags?: string;
  commentsMode?: string;
  includeChildTasks?: boolean;
  embedVideos?: boolean;
  /** Where the token was read from (never the token itself). */
  tokenSource?: string;
}

export const CONFIG_PATH = process.env.AZURE_EXPORT_CONFIG || path.join(__dirname, "config.json");

let cached: CliConfig | undefined;

export function readCliConfig(): CliConfig {
  if (!cached) {
    let fileConfig: CliConfig = {};
    if (fs.existsSync(CONFIG_PATH)) {
      fileConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
    // config.json wins: the env vars may hold another identity's token (e.g. the GitLab MCP
    // server's GITLAB_PERSONAL_ACCESS_TOKEN), so they are only a fallback.
    const envUrl = process.env.GITLAB_URL || process.env.GITLAB_API_URL?.replace(/\/api\/v4\/?$/, "");
    const envTokenName = ["GITLAB_TOKEN", "GITLAB_PERSONAL_ACCESS_TOKEN"].find((name) => process.env[name]);
    cached = {
      ...fileConfig,
      instance: (fileConfig.instance || envUrl || "").replace(/\/+$/, ""),
      token: fileConfig.token || (envTokenName ? process.env[envTokenName] : "") || "",
      tokenSource: fileConfig.token ? CONFIG_PATH : envTokenName ? `variabile ${envTokenName}` : undefined,
    };
  }
  return cached;
}

export function getPreferenceValues<T = Record<string, unknown>>(): T {
  const config = readCliConfig();
  return {
    instance: config.instance,
    token: config.token,
    ignorecerts: config.ignoreCerts ?? false,
    customcacert: config.caCert ?? "",
    exportOutputDir: config.outputDir ?? "",
  } as T;
}

export const environment = { supportPath: path.join(os.tmpdir(), "gitlab-azure-export") };

const noop = async () => undefined;
export const showToast = noop;
export const Toast = { Style: { Animated: "animated", Success: "success", Failure: "failure" } };
export const Clipboard = { copy: noop, paste: noop, readText: noop };
export const LocalStorage = { getItem: noop, setItem: noop, removeItem: noop, allItems: async () => ({}) };
export const Image = { Mask: { Circle: "circle", RoundedRectangle: "roundedRectangle" } };
