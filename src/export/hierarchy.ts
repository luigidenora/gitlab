import { Issue, Label } from "../gitlabapi";
import { queryWorkItem, tryQueryWorkItem, WorkItemQueryTarget } from "./work_item_gql";

export interface RelatedWorkItem {
  iid: number;
  webUrl: string;
  /** GitLab work item type name, e.g. "Issue", "Task", "Epic". */
  typeName: string;
}

export interface WorkItemHierarchy {
  /** GitLab work item type name of the item itself, when GraphQL is available. */
  typeName?: string;
  parent?: RelatedWorkItem;
  children: RelatedWorkItem[];
}

const HIERARCHY_SELECTION = `
  workItemType { name }
  widgets {
    type
    ... on WorkItemWidgetHierarchy {
      parent { iid webUrl workItemType { name } }
      children(first: 100) { nodes { iid webUrl workItemType { name } } }
    }
  }
`;

interface RawRelated {
  iid?: string;
  webUrl?: string;
  workItemType?: { name?: string };
}

function toRelated(raw: RawRelated | null | undefined): RelatedWorkItem | undefined {
  const iid = Number.parseInt(raw?.iid ?? "", 10);
  if (!raw?.webUrl || !Number.isFinite(iid)) {
    return undefined;
  }
  return { iid, webUrl: raw.webUrl, typeName: raw.workItemType?.name ?? "" };
}

/**
 * Reads parent and children of a work item through GraphQL. Never throws: on instances or
 * items without the hierarchy widget it returns an empty hierarchy.
 */
export async function fetchWorkItemHierarchy(target: WorkItemQueryTarget): Promise<WorkItemHierarchy> {
  const node = await tryQueryWorkItem(target, HIERARCHY_SELECTION);
  if (!node) {
    return { children: [] };
  }
  const hierarchy: WorkItemHierarchy = { typeName: node.workItemType?.name, children: [] };
  for (const widget of node.widgets ?? []) {
    if (widget?.type !== "HIERARCHY") {
      continue;
    }
    hierarchy.parent = toRelated(widget.parent);
    hierarchy.children = ((widget.children?.nodes ?? []) as RawRelated[])
      .map(toRelated)
      .filter((child): child is RelatedWorkItem => child !== undefined);
  }
  return hierarchy;
}

const WORK_ITEM_SELECTION = `
  id
  iid
  title
  state
  webUrl
  createdAt
  updatedAt
  workItemType { name }
  widgets {
    type
    ... on WorkItemWidgetDescription { description }
    ... on WorkItemWidgetLabels { labels { nodes { title } } }
  }
`;

/**
 * Loads a work item through GraphQL and maps it to the REST `Issue` shape used by the exporter.
 * Works for every work item type, including group-level ones (epics) that have no project.
 */
export async function fetchWorkItemViaGraphQL(target: WorkItemQueryTarget, projectId?: number): Promise<Issue> {
  const node = await queryWorkItem(target, WORK_ITEM_SELECTION);
  let description = "";
  let labels: Label[] = [];
  for (const widget of node.widgets ?? []) {
    if (widget?.type === "DESCRIPTION") {
      description = widget.description ?? "";
    }
    if (widget?.type === "LABELS") {
      labels = ((widget.labels?.nodes ?? []) as Array<{ title?: string }>).map((label) => ({
        ...new Label(),
        name: label.title ?? "",
      }));
    }
  }
  const issue = new Issue();
  issue.id =
    Number.parseInt(
      String(node.id ?? "")
        .split("/")
        .pop() ?? "0",
      10,
    ) || 0;
  issue.iid = Number.parseInt(node.iid ?? "", 10) || target.iid;
  issue.title = node.title ?? "";
  issue.description = description;
  issue.web_url = node.webUrl ?? "";
  issue.state = (node.state ?? "").toLowerCase();
  issue.created_at = node.createdAt ?? "";
  issue.updated_at = node.updatedAt ?? "";
  issue.project_id = projectId ?? 0;
  issue.labels = labels;
  issue.issue_type = (node.workItemType?.name ?? "").toLowerCase();
  return issue;
}

export function isTaskType(typeName: string | undefined): boolean {
  return (typeName ?? "").trim().toLowerCase() === "task";
}
