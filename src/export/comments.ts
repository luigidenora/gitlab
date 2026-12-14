import type { GitLab } from "../gitlabapi";
import { getErrorMessage } from "../utils";
import { queryWorkItem, WorkItemQueryTarget } from "./work_item_gql";

/** Where GitLab comments go in the Azure CSV. */
export type CommentsMode = "history" | "description" | "none";

interface RawNote {
  id: number;
  body?: string;
  system?: boolean;
  internal?: boolean;
  confidential?: boolean;
  created_at?: string;
  author?: { name?: string; username?: string };
}

export interface ExportedComment {
  author: string;
  createdAt: string;
  body: string;
  internal: boolean;
}

function toExportedComments(notes: RawNote[]): ExportedComment[] {
  return notes
    .filter((note) => !note.system && (note.body ?? "").trim().length > 0)
    .map((note) => ({
      author: note.author?.name
        ? `${note.author.name}${note.author.username ? ` (@${note.author.username})` : ""}`
        : (note.author?.username ?? "unknown"),
      createdAt: note.created_at ?? "",
      body: note.body ?? "",
      internal: Boolean(note.internal ?? note.confidential),
    }));
}

const NOTES_SELECTION = `
  widgets {
    type
    ... on WorkItemWidgetNotes {
      discussions(first: 100) {
        nodes { notes { nodes { id body system internal createdAt author { name username } } } }
      }
    }
  }
`;

interface RawGqlNote {
  id?: string;
  body?: string;
  system?: boolean;
  internal?: boolean;
  createdAt?: string;
  author?: { name?: string; username?: string };
}

async function fetchCommentsViaGraphQL(target: WorkItemQueryTarget): Promise<RawNote[]> {
  const node = await queryWorkItem(target, NOTES_SELECTION);
  const notes: RawNote[] = [];
  for (const widget of node.widgets ?? []) {
    if (widget?.type !== "NOTES") {
      continue;
    }
    for (const discussion of widget.discussions?.nodes ?? []) {
      for (const note of (discussion?.notes?.nodes ?? []) as RawGqlNote[]) {
        notes.push({
          id:
            Number.parseInt(
              String(note.id ?? "")
                .split("/")
                .pop() ?? "0",
              10,
            ) || 0,
          body: note.body,
          system: note.system,
          internal: note.internal,
          created_at: note.createdAt,
          author: note.author,
        });
      }
    }
  }
  return notes.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
}

/**
 * Fetches the user comments of a work item in chronological order (system notes excluded).
 * Uses the REST issues notes API when the item belongs to a project, and the GraphQL notes
 * widget otherwise (group-level items, or types the REST issues API does not serve).
 */
export async function fetchIssueComments(
  gitlab: GitLab,
  target: WorkItemQueryTarget,
  projectId?: number,
): Promise<ExportedComment[]> {
  let restError: unknown;
  if (projectId !== undefined) {
    try {
      const notes: RawNote[] = await gitlab.fetch(
        `projects/${projectId}/issues/${target.iid}/notes`,
        { sort: "asc", order_by: "created_at" },
        true,
      );
      return toExportedComments(notes || []);
    } catch (error) {
      restError = error;
    }
  }
  try {
    return toExportedComments(await fetchCommentsViaGraphQL(target));
  } catch (gqlError) {
    const rest = restError !== undefined ? `REST: ${getErrorMessage(restError)}; ` : "";
    throw new Error(`${rest}GraphQL: ${getErrorMessage(gqlError)}`);
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

/** Renders the comments as one markdown block (author, date, body), separated by rules. */
export function commentsToMarkdown(comments: ExportedComment[]): string {
  return comments
    .map((comment) => {
      const header = `**${comment.author}** — ${formatDate(comment.createdAt)}${comment.internal ? " _(internal note)_" : ""}`;
      return `${header}\n\n${comment.body.trim()}`;
    })
    .join("\n\n---\n\n");
}
