export const PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type Priority = typeof PRIORITIES[number];
export const DEFAULT_LABELS: Record<Priority, string> = {
  urgent: "Urgent", high: "High", medium: "Medium", low: "Low",
};

export function isPriority(value: unknown): value is Priority {
  return PRIORITIES.some((p) => p === value);
}

export function parsePriority(value: unknown): Priority {
  if (isPriority(value)) return value;
  throw new Error(`Unknown priority "${String(value)}". Use ${PRIORITIES.join(", ")}.`);
}

/** A negative result puts the higher priority first. */
export function comparePriority(a: Priority, b: Priority) {
  return PRIORITIES.indexOf(a) - PRIORITIES.indexOf(b);
}

export function priorityLabels(raw: unknown) {
  const labels = { ...DEFAULT_LABELS };
  if (raw && typeof raw === "object") {
    for (const key of PRIORITIES) {
      const label = (raw as Record<string, unknown>)[key];
      if (typeof label === "string" && label.trim()) labels[key] = label.trim();
    }
  }
  return labels;
}
