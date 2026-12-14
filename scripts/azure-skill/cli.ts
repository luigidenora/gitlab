/**
 * Command-line Azure DevOps CSV export: the same code as the Raycast "Export Issues to Azure CSV"
 * command, for the Claude Code skill. Prints only a short summary so that the agent spends no
 * tokens on the issue contents.
 *
 *   node azure-export.cjs [URL or free text ...] [--file urls.txt] [options]   (or URLs on stdin)
 */
import fs from "fs";
import os from "os";
import path from "path";
import { CONFIG_PATH, readCliConfig } from "./raycast-shim";
import { gitlab } from "../../src/common";
import { CommentsMode } from "../../src/export/comments";
import { runExport } from "../../src/export/run_export";

const USAGE = `Uso: node azure-export.cjs [URL...] [--file <urls.txt>] [opzioni]   (oppure URL su stdin)
Opzioni:
  --area <path>          Area Path Azure
  --iteration <path>     Iteration Path Azure
  --tags <a,b>           tag aggiunti a ogni riga
  --comments <mode>      history (default) | description | none
  --no-child-tasks       non includere i task figli delle issue
  --no-videos            non incorporare i video nel CSV
  --out <dir>            cartella di output (default: config.outputDir o Downloads)
  --whoami               mostra a quale utente GitLab appartiene il token (non esporta)`;

const MAX_PRINTED_WARNINGS = 10;

function fail(message: string): never {
  console.log(message);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const options: Record<string, string | boolean> = {};
  const free: string[] = [];
  const valued = new Set(["--file", "--area", "--iteration", "--tags", "--comments", "--out"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (valued.has(arg)) {
      if (i + 1 >= argv.length) {
        fail(`Manca il valore di ${arg}.\n${USAGE}`);
      }
      options[arg.slice(2)] = argv[++i];
    } else if (arg === "--no-child-tasks" || arg === "--no-videos" || arg === "--whoami") {
      options[arg.slice(2)] = true;
    } else if (arg.startsWith("--")) {
      fail(`Opzione sconosciuta: ${arg}\n${USAGE}`);
    } else {
      free.push(arg);
    }
  }
  return { options, free };
}

/** Prints the GitLab identity behind the configured token (never the token itself). */
async function whoami(tokenSource: string) {
  const user = await gitlab.fetch("user");
  const lines = [
    `Token letto da: ${tokenSource}`,
    `Utente: ${user.username} (${user.name}), id ${user.id}, stato ${user.state}`,
    `Account di servizio/bot: ${user.bot ? "SI" : "no"}`,
  ];
  try {
    const token = await gitlab.fetch("personal_access_tokens/self");
    lines.push(
      `Token "${token.name}": scope ${(token.scopes ?? []).join(", ")}, scade ${token.expires_at ?? "mai"}` +
        `${token.active === false ? ", NON attivo" : ""}`,
    );
  } catch {
    lines.push("Dettagli del token non disponibili (non è un personal access token)");
  }
  console.log(lines.join("\n"));
}

async function main() {
  const { options, free } = parseArgs(process.argv.slice(2));
  const config = readCliConfig();

  if (options.whoami) {
    if (!config.instance || !config.token) {
      fail(`Configurazione GitLab mancante: compila "instance" e "token" in ${CONFIG_PATH}.`);
    }
    try {
      await whoami(config.tokenSource ?? "?");
    } catch (error) {
      fail(`Verifica del token fallita: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exit(0);
  }

  let input = free.join("\n");
  if (typeof options.file === "string") {
    input += `\n${fs.readFileSync(options.file, "utf8")}`;
  }
  if (!input.trim() && !process.stdin.isTTY) {
    input = fs.readFileSync(0, "utf8");
  }
  if (!input.trim()) {
    fail(`Nessun URL ricevuto.\n${USAGE}`);
  }
  if (!config.instance || !config.token) {
    fail(
      `Configurazione GitLab mancante: compila "instance" e "token" in ${CONFIG_PATH}` +
        ` (oppure imposta GITLAB_URL e GITLAB_TOKEN).`,
    );
  }

  const commentsMode = String(options.comments ?? config.commentsMode ?? "history") as CommentsMode;
  if (!["history", "description", "none"].includes(commentsMode)) {
    fail(`--comments deve essere history, description o none (ricevuto: ${commentsMode}).`);
  }
  const outputDir = String(options.out || config.outputDir || path.join(os.homedir(), "Downloads"));

  try {
    const result = await runExport(
      {
        issueUrlsInput: input,
        areaPath: String(options.area ?? config.areaPath ?? ""),
        iterationPath: String(options.iteration ?? config.iterationPath ?? ""),
        defaultTags: String(options.tags ?? config.defaultTags ?? ""),
        commentsMode,
        includeChildTasks: options["no-child-tasks"] ? false : (config.includeChildTasks ?? true),
        embedVideos: options["no-videos"] ? false : (config.embedVideos ?? true),
      },
      outputDir,
    );

    const lines = [
      `CSV: ${result.outputFile}`,
      `Righe: ${result.outputRowsCount} (aggiunte da task figli: ${result.childTaskCount}) | commenti: ${result.commentCount}` +
        ` | allegati salvati: ${result.savedAttachments} | avvisi: ${result.warnings.length}`,
    ];
    if (result.warnings.length > 0) {
      const warningsFile = result.outputFile.replace(/\.csv$/i, "_warnings.txt");
      fs.writeFileSync(warningsFile, `${result.warnings.join("\n")}\n`, "utf8");
      lines.push(`Avvisi (elenco completo in ${warningsFile}):`);
      for (const warning of result.warnings.slice(0, MAX_PRINTED_WARNINGS)) {
        lines.push(`- ${warning.length > 300 ? `${warning.slice(0, 300)}...` : warning}`);
      }
      if (result.warnings.length > MAX_PRINTED_WARNINGS) {
        lines.push(`- ...e altri ${result.warnings.length - MAX_PRINTED_WARNINGS}`);
      }
    }
    console.log(lines.join("\n"));
    process.exit(0); // keep-alive sockets would otherwise hold the process open
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const messageLines = message.split("\n");
    fail(
      `Export fallito, nessun CSV generato:\n${messageLines.slice(0, MAX_PRINTED_WARNINGS).join("\n")}` +
        (messageLines.length > MAX_PRINTED_WARNINGS
          ? `\n...e altri ${messageLines.length - MAX_PRINTED_WARNINGS}`
          : ""),
    );
  }
}

main();
