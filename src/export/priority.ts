import { tryQueryWorkItem, WorkItemQueryTarget } from "./work_item_gql";

/** Azure DevOps accepts Priority 1 (highest) .. 4 (lowest). */
const AZURE_MIN_PRIORITY = 1;
const AZURE_MAX_PRIORITY = 4;

const TEXT_PRIORITY_TO_AZURE: Record<string, number> = {
  critical: 1,
  blocker: 1,
  highest: 1,
  urgent: 1,
  high: 2,
  medium: 3,
  normal: 3,
  low: 4,
  lowest: 4,
  minor: 4,
};

function clampAzure(value: number): number {
  return Math.min(AZURE_MAX_PRIORITY, Math.max(AZURE_MIN_PRIORITY, value));
}

/**
 * Converts a raw GitLab priority value (number, "2", "P2", "High", ...) to an Azure priority.
 * Numeric GitLab priorities are 0-based, so they are shifted by +1. Textual values are mapped
 * directly onto the Azure 1..4 scale.
 */
export function gitlabPriorityToAzure(raw: string | number | undefined | null): string {
  if (raw === undefined || raw === null) {
    return "";
  }
  const text = String(raw).trim().toLowerCase();
  if (text.length <= 0) {
    return "";
  }

  const numeric = text.match(/^p?\s*(\d+)$/);
  if (numeric) {
    const value = Number.parseInt(numeric[1], 10);
    return Number.isFinite(value) ? String(clampAzure(value + 1)) : "";
  }

  const mapped = TEXT_PRIORITY_TO_AZURE[text];
  return mapped ? String(mapped) : "";
}

/** Matches `priority::2`, `priority:2`, `Priority: 2`, `priority::P2`, `priority::high`. */
const PRIORITY_LABEL_REGEX = /^priority\s*:{1,2}\s*(.+)$/i;

export function priorityFromLabels(labels: string[]): string {
  const candidates: number[] = [];
  for (const label of labels) {
    const match = label.trim().match(PRIORITY_LABEL_REGEX);
    if (!match) {
      continue;
    }
    const azure = gitlabPriorityToAzure(match[1]);
    if (azure) {
      candidates.push(Number.parseInt(azure, 10));
    }
  }
  if (candidates.length <= 0) {
    return "";
  }
  // If an item carries several priority labels, keep the most important one.
  return String(Math.min(...candidates));
}

// `value` is a Float on number fields and a String on text fields: GraphQL rejects the whole
// query unless the two are aliased.
const CUSTOM_FIELDS_SELECTION = `
  widgets {
    type
    ... on WorkItemWidgetCustomFields {
      customFieldValues {
        customField { name }
        ... on WorkItemSelectFieldValue { selectedOptions { value } }
        ... on WorkItemNumberFieldValue { numberValue: value }
        ... on WorkItemTextFieldValue { textValue: value }
      }
    }
  }
`;

interface CustomFieldValue {
  customField?: { name?: string };
  selectedOptions?: Array<{ value?: string }>;
  numberValue?: number | null;
  textValue?: string | null;
}

/**
 * Reads the native GitLab (Premium/Ultimate) "Priority" custom field of a work item, if the
 * instance and the work item type define one. Returns the Azure priority or "" when unavailable.
 * Never throws: older instances without custom fields simply fall back to labels.
 */
export async function fetchNativePriority(target: WorkItemQueryTarget): Promise<string> {
  // Custom fields not supported by this instance/type: no node, fall back to labels.
  const node = await tryQueryWorkItem(target, CUSTOM_FIELDS_SELECTION);
  const widgets: Array<{ customFieldValues?: CustomFieldValue[] }> = node?.widgets ?? [];

  for (const widget of widgets) {
    for (const fieldValue of widget.customFieldValues ?? []) {
      const name = fieldValue.customField?.name ?? "";
      if (!/priorit/i.test(name)) {
        continue;
      }
      const raw = fieldValue.selectedOptions?.[0]?.value ?? fieldValue.numberValue ?? fieldValue.textValue;
      const azure = gitlabPriorityToAzure(raw);
      if (azure) {
        return azure;
      }
    }
  }
  return "";
}
