// Builds the Azure CSV export CLI into a single file and installs it as a Claude Code skill.
//   node scripts/azure-skill/build.mjs [target dir]   (default: ~/.claude/skills/azure-csv-export)
// An existing config.json in the target is never overwritten.
import { build } from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(process.argv[2] || path.join(os.homedir(), ".claude", "skills", "azure-csv-export"));
fs.mkdirSync(target, { recursive: true });

await build({
  entryPoints: [path.join(here, "cli.ts")],
  outfile: path.join(target, "azure-export.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  logLevel: "warning",
  // Bundled dependencies trigger Node deprecation warnings: noise the agent would read as tokens.
  banner: { js: "process.noDeprecation = true;" },
  alias: { "@raycast/api": path.join(here, "raycast-shim.ts") },
});

fs.copyFileSync(path.join(here, "SKILL.md"), path.join(target, "SKILL.md"));

const configFile = path.join(target, "config.json");
if (!fs.existsSync(configFile)) {
  const template = {
    instance: "https://gitlab.example.com",
    token: "",
    ignoreCerts: false,
    caCert: "",
    outputDir: "",
    areaPath: "",
    iterationPath: "",
    defaultTags: "",
    commentsMode: "history",
    includeChildTasks: true,
    embedVideos: true,
  };
  fs.writeFileSync(configFile, `${JSON.stringify(template, null, 2)}\n`, "utf8");
  console.log(`config.json creato: compila instance e token in ${configFile}`);
}
console.log(`Skill installata in ${target}`);
