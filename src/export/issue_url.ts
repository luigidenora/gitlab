export interface ParsedIssueRef {
  originalUrl: string;
  /** Full path of the project, or of the group for group-level work items (epics). */
  fullPath: string;
  /** The URL is a group page (`/groups/<group>/-/...`): the item has no project. */
  isGroup: boolean;
  itemIid: number;
}

export interface IssueUrlParseResult {
  refs: ParsedIssueRef[];
  errors: string[];
}

/** Every URL with a GitLab `/-/` route; the ones that are not work items are reported as unsupported. */
const GITLAB_ROUTE_URL_REGEX = /https?:\/\/[^\s)<>"']+\/-\/[^\s)<>"']*/gi;

/**
 * Routes (after `/-/`) whose next segment is a work item iid. Issues, tasks, incidents and
 * test cases share the issue iid sequence of their project; epics that of their group.
 */
const ITEM_ROUTES: string[][] = [
  ["work_items"],
  ["issues", "incident"],
  ["issues"],
  ["epics"],
  ["quality", "test_cases"],
];

function normalizeIssueUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/[),.;]+$/, "");
}

function iidFromRoute(route: string[]): number | undefined {
  for (const prefix of ITEM_ROUTES) {
    if (!prefix.every((segment, index) => route[index] === segment)) {
      continue;
    }
    const iidRaw = route[prefix.length] ?? "";
    if (/^\d+$/.test(iidRaw)) {
      const iid = Number.parseInt(iidRaw, 10);
      if (iid > 0) {
        return iid;
      }
    }
  }
  return undefined;
}

/**
 * GitLab list and board pages open an item in a side drawer and record it in
 * `?show=<base64 JSON {"iid","full_path","id"}>`: that is the item the user was looking at.
 */
function itemFromShowParam(show: string | null): { fullPath: string; iid: number } | undefined {
  if (!show) {
    return undefined;
  }
  try {
    // URLSearchParams turns an unencoded "+" of the base64 into a space.
    const data = JSON.parse(Buffer.from(show.replace(/ /g, "+"), "base64").toString("utf8"));
    const iid = Number.parseInt(String(data?.iid ?? ""), 10);
    const fullPath = String(data?.full_path ?? "").replace(/^\/+|\/+$/g, "");
    if (Number.isFinite(iid) && iid > 0 && fullPath) {
      return { fullPath, iid };
    }
  } catch {
    // not a drawer link
  }
  return undefined;
}

function parseIssueUrl(rawUrl: string): ParsedIssueRef | undefined {
  const url = new URL(normalizeIssueUrl(rawUrl));
  const segments = url.pathname.split("/").filter(Boolean);
  const separatorIndex = segments.indexOf("-");

  if (separatorIndex <= 0) {
    return undefined;
  }

  const isGroupPage = segments[0] === "groups";
  const pagePath = segments.slice(isGroupPage ? 1 : 0, separatorIndex).join("/");

  const shown = itemFromShowParam(url.searchParams.get("show"));
  if (shown) {
    // The drawer item may live in another project; group-level items are told apart later,
    // when the project lookup fails.
    return {
      originalUrl: url.toString(),
      fullPath: shown.fullPath,
      isGroup: isGroupPage && shown.fullPath.toLowerCase() === pagePath.toLowerCase(),
      itemIid: shown.iid,
    };
  }

  const itemIid = iidFromRoute(segments.slice(separatorIndex + 1));
  if (itemIid === undefined || !pagePath) {
    return undefined;
  }

  return {
    originalUrl: url.toString(),
    fullPath: pagePath,
    isGroup: isGroupPage,
    itemIid,
  };
}

export function parseIssueUrls(input: string): IssueUrlParseResult {
  const refs: ParsedIssueRef[] = [];
  const errors: string[] = [];
  const dedupe = new Set<string>();

  const matches = input.match(GITLAB_ROUTE_URL_REGEX) ?? [];
  if (matches.length <= 0) {
    return {
      refs: [],
      errors: ["No valid issue/work item URLs found in input text."],
    };
  }

  for (const rawUrl of matches) {
    try {
      const parsed = parseIssueUrl(rawUrl);
      if (!parsed) {
        errors.push(`Unsupported issue/work item URL format: ${rawUrl}`);
        continue;
      }

      const key = `${parsed.fullPath.toLowerCase()}#${parsed.itemIid}`;
      if (dedupe.has(key)) {
        continue;
      }

      dedupe.add(key);
      refs.push(parsed);
    } catch {
      errors.push(`Invalid URL: ${rawUrl}`);
    }
  }

  return { refs, errors };
}
