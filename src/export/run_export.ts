import path from "path";
import fs from "fs/promises";

import { gitlab } from "../common";
import { Issue, Project } from "../gitlabapi";
import { getErrorMessage } from "../utils";
import { AZURE_LONG_TEXT_LIMIT, issueToAzureCsvRow, toAzureCsv } from "./azure_csv";
import { ParsedIssueRef, parseIssueUrls } from "./issue_url";
import { fetchWorkItemHierarchy, fetchWorkItemViaGraphQL, isTaskType } from "./hierarchy";
import { embedIssueMediaInMarkdown, UploadTarget } from "./media_embed";
import { WorkItemQueryTarget } from "./work_item_gql";
import { fetchNativePriority } from "./priority";
import { CommentsMode, commentsToMarkdown, fetchIssueComments } from "./comments";

export interface ExportFormValues {
  issueUrlsInput: string;
  areaPath: string;
  iterationPath: string;
  defaultTags: string;
  embedVideos: boolean;
  includeChildTasks: boolean;
  commentsMode: CommentsMode;
}

export interface ExportProgress {
  current: number;
  total: number;
  successCount: number;
  warningCount: number;
  currentLabel: string;
  lastItem?: {
    label: string;
    status: "ok" | "warn";
    message?: string;
  };
}

export interface ExportResult {
  outputRowsCount: number;
  /** Rows added by child-task discovery, i.e. not among the pasted URLs. */
  childTaskCount: number;
  commentCount: number;
  savedAttachments: number;
  warnings: string[];
  outputFile: string;
  outputDir: string;
}

interface ExportedItem {
  key: string;
  label: string;
  issue: Issue;
  descriptionMarkdown: string;
  historyMarkdown: string;
  nativePriority: string;
}

function itemKey(fullPath: string, iid: number): string {
  return `${fullPath.toLowerCase()}#${iid}`;
}

function refFromWebUrl(webUrl: string): ParsedIssueRef | undefined {
  return parseIssueUrls(webUrl).refs[0];
}

function queryTarget(ref: ParsedIssueRef): WorkItemQueryTarget {
  return { fullPath: ref.fullPath, iid: ref.itemIid, isGroup: ref.isGroup };
}

/** The item's project, or `undefined` for group-level items (epics) and unreachable projects. */
async function findProject(ref: ParsedIssueRef, failures: string[]): Promise<Project | undefined> {
  if (ref.isGroup) {
    return undefined;
  }
  try {
    return await gitlab.getProjectByPath(ref.fullPath);
  } catch (error) {
    failures.push(`project lookup: ${getErrorMessage(error)}`);
    return undefined;
  }
}

async function fetchIssueForRef(ref: ParsedIssueRef, project: Project | undefined, failures: string[]): Promise<Issue> {
  // Issue, task, incident and test case work items are served by the REST issues API, whatever
  // their web URL (/-/issues/ or /-/work_items/). Every other type, and group-level items, only
  // by GraphQL. Each failed attempt is reported if none succeeds.
  if (project) {
    try {
      return await gitlab.getIssue(project.id, ref.itemIid, {});
    } catch (error) {
      failures.push(`REST issues API: ${getErrorMessage(error)}`);
    }
  }
  try {
    return await fetchWorkItemViaGraphQL(queryTarget(ref), project?.id);
  } catch (error) {
    failures.push(`GraphQL: ${getErrorMessage(error)}`);
  }
  throw new Error(`cannot load work item #${ref.itemIid} of ${ref.fullPath} - ${failures.join("; ")}`);
}

/** Exports the work items referenced by `values.issueUrlsInput` to an Azure DevOps CSV in `outputDir`. */
export async function runExport(
  values: ExportFormValues,
  outputDir: string,
  onProgress: (progress: ExportProgress) => void = () => undefined,
): Promise<ExportResult> {
  const parseResult = parseIssueUrls(values.issueUrlsInput || "");

  if (parseResult.refs.length <= 0) {
    throw new Error(parseResult.errors.join("\n") || "No issue/work item URLs to process.");
  }

  const warnings: string[] = [...parseResult.errors];
  let successCount = 0;

  await fs.mkdir(outputDir, { recursive: true });
  const baseName = `gitlab-issues-azure-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const attachmentsFolderName = `${baseName}_attachments`;
  let savedAttachments = 0;
  let commentCount = 0;

  // Work queue: the pasted URLs first, then (optionally) the child tasks discovered along the way.
  const queue: ParsedIssueRef[] = [];
  const queued = new Set<string>();
  const enqueue = (ref: ParsedIssueRef) => {
    const key = itemKey(ref.fullPath, ref.itemIid);
    if (!queued.has(key)) {
      queued.add(key);
      queue.push(ref);
    }
  };
  parseResult.refs.forEach(enqueue);
  const pastedKeys = new Set(queued);

  const exported: ExportedItem[] = [];

  for (let i = 0; i < queue.length; i++) {
    const ref = queue[i];
    const current = i + 1;
    const currentLabel = `${ref.fullPath}#${ref.itemIid}`;
    const key = itemKey(ref.fullPath, ref.itemIid);
    const target = queryTarget(ref);

    onProgress({ current, total: queue.length, successCount, warningCount: warnings.length, currentLabel });

    try {
      const failures: string[] = [];
      const project = await findProject(ref, failures);
      const issue = await fetchIssueForRef(ref, project, failures);

      if (values.includeChildTasks) {
        const hierarchy = await fetchWorkItemHierarchy(target);
        for (const child of hierarchy.children) {
          const childRef = isTaskType(child.typeName) ? refFromWebUrl(child.webUrl) : undefined;
          if (childRef) {
            enqueue(childRef);
          }
        }
      }

      const commentsMode: CommentsMode = values.commentsMode || "history";
      let commentsMarkdown = "";
      if (commentsMode !== "none") {
        try {
          const comments = await fetchIssueComments(gitlab, target, project?.id);
          commentsMarkdown = commentsToMarkdown(comments);
          commentCount += comments.length;
        } catch (commentsError) {
          warnings.push(`Issue ${currentLabel}: comments not exported (${getErrorMessage(commentsError)})`);
        }
      }

      const itemFolder = `${ref.fullPath.split("/").join("_")}_${ref.itemIid}`;
      const uploadTarget: UploadTarget = project ? { projectId: project.id } : { groupPath: ref.fullPath };
      const embedOptions = {
        embedVideos: values.embedVideos,
        attachmentsDir: path.join(outputDir, attachmentsFolderName, itemFolder),
        attachmentsDisplayDir: `${attachmentsFolderName}/${itemFolder}`,
      };
      const embed = async (markdown: string, context: string) => {
        const result = await embedIssueMediaInMarkdown(markdown, gitlab, uploadTarget, embedOptions);
        savedAttachments += result.savedFiles;
        for (const mediaWarning of result.warnings) {
          warnings.push(`Issue ${currentLabel}${context}: ${mediaWarning}`);
        }
        return result.markdown;
      };

      // "description" mode: comments share the description field (and its size budget);
      // "history" mode: comments go to the Azure History (Discussion) field with their own budget.
      const descriptionSource =
        commentsMode === "description" && commentsMarkdown
          ? `${issue.description || ""}\n\n---\n\n## GitLab comments\n\n${commentsMarkdown}`
          : issue.description || "";
      const descriptionMarkdown = await embed(descriptionSource, "");
      const historyMarkdown =
        commentsMode === "history" && commentsMarkdown
          ? await embed(`**GitLab comments**\n\n${commentsMarkdown}`, " (comments)")
          : "";

      exported.push({
        key,
        label: currentLabel,
        issue,
        descriptionMarkdown,
        historyMarkdown,
        nativePriority: await fetchNativePriority(target),
      });
      successCount++;

      onProgress({
        current,
        total: queue.length,
        successCount,
        warningCount: warnings.length,
        currentLabel,
        lastItem: { label: currentLabel, status: "ok" },
      });
    } catch (error) {
      const message = getErrorMessage(error);
      warnings.push(`Issue ${currentLabel}: ${message}`);

      onProgress({
        current,
        total: queue.length,
        successCount,
        warningCount: warnings.length,
        currentLabel,
        lastItem: { label: currentLabel, status: "warn", message },
      });
    }
  }

  if (exported.length <= 0) {
    throw new Error(warnings.join("\n") || "No rows generated for CSV.");
  }

  // Flat CSV: GitLab tasks are imported as standalone PBI/Bug, without parent-child links.
  const outputRows = exported.map((item) => {
    const row = issueToAzureCsvRow(item.issue, item.descriptionMarkdown, {
      areaPath: values.areaPath,
      iterationPath: values.iterationPath,
      defaultTags: values.defaultTags,
      nativePriority: item.nativePriority,
      historyMarkdown: item.historyMarkdown,
    });
    const longFields: Array<[string, string]> = [
      ["description", row.Description || row["Repro Steps"]],
      ["comments (History)", row.History],
    ];
    for (const [fieldName, value] of longFields) {
      if (value.length > AZURE_LONG_TEXT_LIMIT) {
        warnings.push(
          `Issue ${item.label}: ${fieldName} is ${value.length} characters, above the Azure limit (~${AZURE_LONG_TEXT_LIMIT}); the import may fail or truncate it`,
        );
      }
    }
    return row;
  });

  const csv = toAzureCsv(outputRows);
  const outputFile = path.join(outputDir, `${baseName}.csv`);
  await fs.writeFile(outputFile, csv, "utf-8");

  return {
    outputRowsCount: outputRows.length,
    commentCount,
    childTaskCount: exported.filter((item) => !pastedKeys.has(item.key)).length,
    savedAttachments,
    warnings,
    outputFile,
    outputDir,
  };
}
