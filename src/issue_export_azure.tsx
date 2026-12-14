import {
  Action,
  ActionPanel,
  Clipboard,
  Form,
  getPreferenceValues,
  open,
  popToRoot,
  showToast,
  Toast,
} from "@raycast/api";
import { useState } from "react";
import os from "os";
import path from "path";

import { ExportFormValues, ExportProgress, runExport } from "./export/run_export";
import { getErrorMessage } from "./utils";

interface Preferences {
  exportOutputDir?: string;
}

function getOutputDirectory(): string {
  const preferences = getPreferenceValues<Preferences>();
  const configuredPath = preferences.exportOutputDir?.trim();
  if (configuredPath && configuredPath.length > 0) {
    return configuredPath;
  }
  return path.join(os.homedir(), "Downloads");
}

export default function ExportIssuesToAzureCsvCommand() {
  const [isLoading, setIsLoading] = useState(false);
  const [uiError, setUiError] = useState<string>();
  const [uiWarnings, setUiWarnings] = useState<string[]>([]);
  const [progressInfo, setProgressInfo] = useState<ExportProgress>();
  const [progressItems, setProgressItems] = useState<Array<{ label: string; status: "ok" | "warn"; message?: string }>>(
    [],
  );

  const warningPreview = uiWarnings.slice(0, 8).join("\n");

  async function onSubmit(values: ExportFormValues) {
    setIsLoading(true);
    setUiError(undefined);
    setUiWarnings([]);
    setProgressInfo(undefined);
    setProgressItems([]);

    const progressToast = await showToast({
      style: Toast.Style.Animated,
      title: "Exporting Azure Csv",
      message: "Preparing issue list...",
    });

    try {
      const result = await runExport(values, getOutputDirectory(), (progress) => {
        setProgressInfo(progress);
        if (progress.lastItem) {
          setProgressItems((prev) => [progress.lastItem!, ...prev].slice(0, 10));
        }
        progressToast.title = `Processing ${progress.current}/${progress.total}`;
        progressToast.message = `${progress.currentLabel} | success: ${progress.successCount}, warnings: ${progress.warningCount}`;
      });

      const warningCount = result.warnings.length;
      progressToast.style = Toast.Style.Success;
      progressToast.title = "Azure Csv Exported";
      progressToast.message = `${result.outputRowsCount} rows saved${
        result.childTaskCount > 0 ? ` (${result.childTaskCount} from child tasks)` : ""
      }${result.commentCount > 0 ? `, ${result.commentCount} comment(s)` : ""}${
        result.savedAttachments > 0 ? `, ${result.savedAttachments} attachment file(s)` : ""
      }${warningCount > 0 ? `, ${warningCount} warning(s)` : ""}`;
      progressToast.primaryAction = {
        title: "Open Output Folder",
        onAction: async () => {
          await open(result.outputDir);
        },
      };
      progressToast.secondaryAction = {
        title: "Copy File Path",
        onAction: async () => {
          await Clipboard.copy(result.outputFile);
        },
      };

      // Open the folder, not the CSV: Excel truncates cells above 32,767 characters, so re-saving the
      // file from Excel would destroy the embedded base64 media.
      await open(result.outputDir);

      if (warningCount > 0) {
        setUiWarnings(result.warnings);
      } else {
        await popToRoot();
      }
    } catch (error) {
      const errorMessage = getErrorMessage(error);
      progressToast.style = Toast.Style.Failure;
      progressToast.title = "Azure Csv Export Failed";
      progressToast.message = errorMessage;
      setUiError(errorMessage);
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <Form
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Export Csv for Azure" onSubmit={onSubmit} />
          {uiError ? <Action.CopyToClipboard title="Copy Last Error" content={uiError} /> : null}
          {uiWarnings.length > 0 ? (
            <Action.CopyToClipboard title="Copy Warnings" content={uiWarnings.join("\n")} />
          ) : null}
        </ActionPanel>
      }
    >
      {uiError ? <Form.Description title="Last Error" text={uiError} /> : null}
      {uiWarnings.length > 0 ? (
        <Form.Description
          title="Warnings"
          text={`${warningPreview}${uiWarnings.length > 8 ? `\n...and ${uiWarnings.length - 8} more` : ""}`}
        />
      ) : null}
      {isLoading ? (
        <>
          <Form.Description
            title="Progress"
            text={`Processing ${progressInfo?.current ?? 0}/${progressInfo?.total ?? 0}\nCurrent: ${progressInfo?.currentLabel ?? "-"}\nSuccess: ${progressInfo?.successCount ?? 0}\nWarnings: ${progressInfo?.warningCount ?? 0}`}
          />
          <Form.Description
            title="Recent Items"
            text={
              progressItems.length > 0
                ? progressItems
                    .map(
                      (item) =>
                        `${item.status === "ok" ? "OK" : "WARN"} | ${item.label}${item.message ? ` | ${item.message}` : ""}`,
                    )
                    .join("\n")
                : "Waiting for first item..."
            }
          />
        </>
      ) : (
        <>
          <Form.TextArea
            id="issueUrlsInput"
            title="Issue/Work Item URLs"
            placeholder="Paste issue/work item URLs in free text (one or more). The command clones GitLab uploads and embeds media in CSV."
            info="Examples: https://gitlab.com/group/project/-/issues/123 or .../-/work_items/123"
          />
          <Form.Separator />
          <Form.TextField id="areaPath" title="Default Area Path" placeholder="MyOrg\\MyArea" storeValue />
          <Form.TextField id="iterationPath" title="Default Iteration Path" placeholder="MyOrg\\Sprint 42" storeValue />
          <Form.TextField id="defaultTags" title="Default Tags" placeholder="migration,gitlab" storeValue />
          <Form.Checkbox
            id="includeChildTasks"
            label="Include child tasks of exported issues"
            info="Child tasks are added as standalone rows. Issues and tasks are both imported as Product Backlog Item or Bug, never as Azure Tasks."
            defaultValue={true}
            storeValue
          />
          <Form.Dropdown
            id="commentsMode"
            title="GitLab Comments"
            info="History = Azure Discussion field (one entry with all comments). Description = appended below the description. System notes are never exported."
            defaultValue="history"
            storeValue
          >
            <Form.Dropdown.Item value="history" title="Export to History (Discussion)" />
            <Form.Dropdown.Item value="description" title="Append to Description" />
            <Form.Dropdown.Item value="none" title="Don't export" />
          </Form.Dropdown>
          <Form.Checkbox
            id="embedVideos"
            label="Embed Videos as Base64 when possible"
            info="Videos count against the ~1M character Azure field limit and may be stripped by Azure. Every attachment is always saved next to the CSV in a *_attachments folder."
            defaultValue={true}
            storeValue
          />
        </>
      )}
    </Form>
  );
}
