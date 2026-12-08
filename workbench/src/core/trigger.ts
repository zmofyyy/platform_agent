import type { NormalizedEvent } from "./event.ts";
import type { TriggerSource, Workflow } from "./workflow.ts";
import { matchesSource } from "./sources.ts";
import type { EventSourceConfig, SourceRegistry } from "./sources.ts";

export interface TriggerMatch {
  matched: boolean;
  source?: TriggerSource | EventSourceConfig;
  reason: string;
}

/**
 * Stage 01 - does this workflow want this event?
 * When a runtime source registry is present it wins over the YAML trigger list,
 * so sources added in the workbench take effect immediately.
 */
export function matchesTrigger(
  workflow: Workflow,
  event: NormalizedEvent,
  registry?: SourceRegistry,
): TriggerMatch {
  const runtime = registry?.list() ?? [];
  const candidates: EventSourceConfig[] = runtime.length
    ? runtime
    : (workflow.trigger?.sources ?? []).map((s) => ({
        id: s.type,
        type: s.type,
        path: "/hooks/" + s.type,
        events: s.events ?? [],
        filter: s.filter,
        enabled: true,
      }));

  if (candidates.length === 0) {
    return { matched: true, reason: "No trigger declared, accepting every source" };
  }

  for (const source of candidates) {
    if (source.type !== "*" && source.type !== event.source) continue;
    if (source.enabled === false) continue;
    if (source.events.length && !source.events.includes(event.type)) continue;
    const result = matchesSource(source, event);
    if (result.ok) return { matched: true, source, reason: result.reason };
    return {
      matched: false,
      source,
      reason: "Source " + event.source + " matched the type but failed the filter: " + (source.filter ?? "(not configured)"),
    };
  }
  return { matched: false, reason: "No trigger accepts source " + event.source + "/" + event.type };
}
