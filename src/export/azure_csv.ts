import { Issue } from "../gitlabapi";
import { marked } from "marked";
import { priorityFromLabels } from "./priority";

export interface AzureMappingOptions {
  areaPath: string;
  iterationPath: string;
  defaultTags: string;
  /** Priority already converted to the Azure scale from the native GitLab field (takes precedence over labels). */
  nativePriority?: string;
  /** GitLab comments (markdown) for the Azure History/Discussion field. */
  historyMarkdown?: string;
}

export interface AzureCsvRow {
  ID: string;
  "System Info": string;
  Title: string;
  "Work Item Type": string;
  Tags: string;
  State: string;
  Priority: string;
  Effort: string;
  "Repro Steps": string;
  Description: string;
  "Area Path": string;
  "Iteration Path": string;
  History: string;
}

const EFFORT_REGEX = /(?:### )?Effort(?:\(h\))?[\s\n\r]+(\d+)/i;

function labelsToNames(labels: Issue["labels"]): string[] {
  return (labels || []).map((label) => {
    if (typeof label === "string") {
      return label;
    }
    return label.name || "";
  });
}

/**
 * GitLab issues and tasks are both imported as a Bug or a Product Backlog Item, never as an Azure
 * Task: there is no 1:1 mapping between the two hierarchies.
 */
type AzureWorkItemType = "Bug" | "Product Backlog Item";

/** Azure DevOps long-text (HTML) fields accept roughly 1M characters. */
export const AZURE_LONG_TEXT_LIMIT = 1_000_000;

/** Effort from the description's "Effort(h)" section, else the GitLab time estimate in hours, else 0. */
function extractEffort(issue: Issue, description: string): string {
  const match = EFFORT_REGEX.exec(description);
  if (match) {
    return match[1];
  }
  if (issue.time_estimate && issue.time_estimate > 0) {
    return String(Math.round((issue.time_estimate / 3600) * 100) / 100);
  }
  return "0";
}

function isBugTitle(title: string): boolean {
  return title.toLowerCase().includes("bug");
}

function csvEscape(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (/[",\n]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

function markdownToHtml(markdown: string): string {
  const parsed = marked.parse(markdown);
  return typeof parsed === "string" ? parsed : markdown;
}

export function issueToAzureCsvRow(
  issue: Issue,
  descriptionWithEmbeddedMedia: string,
  options: AzureMappingOptions,
): AzureCsvRow {
  const title = `${issue.iid} ${issue.title || "Untitled"}`;
  const workItemType: AzureWorkItemType = isBugTitle(title) ? "Bug" : "Product Backlog Item";
  const isBug = workItemType === "Bug";
  const labels = labelsToNames(issue.labels);
  const url = issue.web_url || "";

  const defaultTags = options.defaultTags?.trim();
  const labelTags = labels.join(",");
  const tags = [labelTags, defaultTags].filter((value) => value && value.length > 0).join(",");

  const markdownDescription = `[#${issue.iid}](${url})

${descriptionWithEmbeddedMedia}`;
  const htmlDescription = markdownToHtml(markdownDescription);

  return {
    ID: "",
    "System Info": "",
    Title: title,
    "Work Item Type": workItemType,
    Tags: tags,
    State: "New",
    Priority: options.nativePriority || priorityFromLabels(labels),
    Effort: extractEffort(issue, descriptionWithEmbeddedMedia),
    "Repro Steps": isBug ? htmlDescription : "",
    Description: isBug ? "" : htmlDescription,
    "Area Path": options.areaPath,
    "Iteration Path": options.iterationPath,
    History: options.historyMarkdown ? markdownToHtml(options.historyMarkdown) : "",
  };
}

export function toAzureCsv(rows: AzureCsvRow[]): string {
  const headers: Array<keyof AzureCsvRow> = [
    "ID",
    "System Info",
    "Title",
    "Work Item Type",
    "Tags",
    "State",
    "Priority",
    "Effort",
    "Repro Steps",
    "Description",
    "Area Path",
    "Iteration Path",
    "History",
  ];

  const lines: string[] = [];
  lines.push(headers.join(","));

  for (const row of rows) {
    const values = headers.map((header) => csvEscape(row[header] || ""));
    lines.push(values.join(","));
  }

  // BOM so Azure/Excel read accented characters as UTF-8.
  const bom = String.fromCharCode(0xfeff);
  return `${bom}${lines.join("\n")}\n`;
}
