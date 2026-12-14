import { gql } from "@apollo/client";
import { getGitLabGQL } from "../common";
import { getErrorMessage } from "../utils";

/**
 * GraphQL entry points that can return a single work item. GitLab moved work items between them
 * over the releases (project.workItems -> namespace/group.workItem), and group-level items
 * (epics) are not reachable from `project` at all, so each one is tried in turn.
 */
interface WorkItemRoot {
  name: string;
  projectOnly: boolean;
  build: (selection: string) => string;
  extract: (data: any) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const ROOTS: WorkItemRoot[] = [
  {
    name: "project.workItems",
    projectOnly: true,
    build: (selection) =>
      `query ExportWorkItem($fullPath: ID!, $iid: String!) { project(fullPath: $fullPath) { workItems(iid: $iid, first: 1) { nodes { ${selection} } } } }`,
    extract: (data) => data?.project?.workItems?.nodes?.[0],
  },
  {
    name: "namespace.workItem",
    projectOnly: false,
    build: (selection) =>
      `query ExportWorkItem($fullPath: ID!, $iid: String!) { namespace(fullPath: $fullPath) { workItem(iid: $iid) { ${selection} } } }`,
    extract: (data) => data?.namespace?.workItem,
  },
  {
    name: "group.workItem",
    projectOnly: false,
    build: (selection) =>
      `query ExportWorkItem($fullPath: ID!, $iid: String!) { group(fullPath: $fullPath) { workItem(iid: $iid) { ${selection} } } }`,
    extract: (data) => data?.group?.workItem,
  },
];

/**
 * Root that last returned a work item, for project and for group items separately: tried first
 * next time, to avoid failing round trips.
 */
const preferredRoots: { project?: string; group?: string } = {};

export interface WorkItemQueryTarget {
  /** Full path of the project, or of the group for group-level work items. */
  fullPath: string;
  iid: number;
  /** The URL said `/groups/...`: skip the project-only entry point. */
  isGroup?: boolean;
}

/**
 * Runs `selection` on the work item `iid` of `fullPath` and returns the work item node.
 * Throws with the reason of every attempt when no entry point returns the item.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function queryWorkItem(target: WorkItemQueryTarget, selection: string): Promise<any> {
  const scope = target.isGroup ? "group" : "project";
  const preferred = preferredRoots[scope];
  const roots = ROOTS.filter((root) => !(target.isGroup && root.projectOnly)).sort(
    (a, b) => Number(b.name === preferred) - Number(a.name === preferred),
  );
  const failures: string[] = [];
  for (const root of roots) {
    try {
      const result = await getGitLabGQL().client.query({
        query: gql(root.build(selection)),
        variables: { fullPath: target.fullPath, iid: String(target.iid) },
        fetchPolicy: "no-cache",
        errorPolicy: "all",
      });
      const node = root.extract(result.data);
      if (node) {
        preferredRoots[scope] = root.name;
        return node;
      }
      const errors = (result.errors ?? []).map((error) => error.message).join(", ");
      failures.push(`${root.name}: ${errors || "not found"}`);
    } catch (error) {
      failures.push(`${root.name}: ${getErrorMessage(error)}`);
    }
  }
  throw new Error(failures.join("; "));
}

/** Same as `queryWorkItem`, but returns `undefined` instead of throwing. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function tryQueryWorkItem(target: WorkItemQueryTarget, selection: string): Promise<any | undefined> {
  try {
    return await queryWorkItem(target, selection);
  } catch {
    return undefined;
  }
}
