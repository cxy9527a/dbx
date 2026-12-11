import type { QueryResult } from "@/types/database";

export const sqlServerDeadlocksSql = `DECLARE @dbx_health xml;
SELECT @dbx_health = CAST(t.target_data AS xml)
FROM sys.dm_xe_session_targets AS t JOIN sys.dm_xe_sessions AS s ON t.event_session_address = s.address
WHERE s.name = N'system_health' AND t.target_name = N'ring_buffer';
SELECT CASE WHEN @dbx_health IS NULL THEN 0 ELSE 1 END AS available,
       @dbx_health.value('(/RingBufferTarget/@truncated)[1]', 'int') AS ring_truncated,
       events.event_time, events.graph
FROM (SELECT 1 AS anchor) AS source
OUTER APPLY (
  SELECT TOP (20) e.value('(@timestamp)[1]', 'nvarchar(40)') AS event_time,
         CONVERT(nvarchar(max), e.query('(data[@name="xml_report"]/value/deadlock)[1]')) AS graph
  FROM @dbx_health.nodes('/RingBufferTarget/event[@name="xml_deadlock_report"]') AS reports(e)
  ORDER BY event_time DESC
) AS events
ORDER BY events.event_time DESC;`;

export interface SqlServerDeadlockEvent {
  timestamp: string;
  xml: string;
}

export function readSqlServerDeadlocks(result: QueryResult) {
  const incomplete = () => new Error("Incomplete SQL Server deadlock metadata");
  if (result.error || result.execution_error) throw result.error || incomplete();
  if (result.truncated || result.has_more || result.columns.map((name) => name.toLowerCase()).join(",") !== "available,ring_truncated,event_time,graph" || !result.rows.length) throw incomplete();
  const events: SqlServerDeadlockEvent[] = [];
  let ringTruncated = false;
  for (const [available, truncated, timestamp, xml] of result.rows) {
    if (String(available) === "0" && timestamp == null && xml == null && result.rows.length === 1) return { available: false, ringTruncated: false, events };
    if (String(available) !== "1") throw incomplete();
    ringTruncated ||= String(truncated) === "1";
    if (timestamp == null && xml == null && result.rows.length === 1) continue;
    if (typeof timestamp !== "string" || !timestamp || typeof xml !== "string" || !xml.trim()) throw incomplete();
    events.push({ timestamp, xml });
  }
  return { available: true, ringTruncated, events };
}

export function sqlServerDeadlockGraph(xml: string) {
  if (/<!DOCTYPE\b/i.test(xml)) return;
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const deadlock = doc.documentElement;
  if (deadlock.localName !== "deadlock" || doc.getElementsByTagName("parsererror").length) return;
  const victims = new Set(Array.from(deadlock.querySelectorAll("victim-list > victimProcess"), (node) => node.getAttribute("id")));
  const processes = new Map<string, { id: string; spid: string; victim: boolean }>();
  for (const node of deadlock.querySelectorAll("process-list > process")) {
    const id = node.getAttribute("id"),
      spid = node.getAttribute("spid");
    if (!id || !spid || processes.has(id)) return;
    processes.set(id, { id, spid, victim: victims.has(id) });
  }
  const resources = deadlock.querySelector("resource-list");
  if (!processes.size || !resources?.children.length) return;
  const edges = [];
  for (const resource of resources.children) {
    const owners = resource.querySelectorAll("owner-list > owner");
    const waiters = resource.querySelectorAll("waiter-list > waiter");
    if (!owners.length || !waiters.length) return;
    const resourceId = resource.getAttribute("id");
    const name = resource.getAttribute("objectname") || resourceId || resource.localName;
    for (const waiter of waiters) {
      for (const owner of owners) {
        const waiting = processes.get(waiter.getAttribute("id") ?? ""),
          holding = processes.get(owner.getAttribute("id") ?? "");
        if (!waiting || !holding || edges.length >= 1024) return;
        edges.push({ waiting, holding, resource: name, resourceId: name === resourceId ? null : resourceId, index: resource.getAttribute("indexname"), requested: waiter.getAttribute("mode"), held: owner.getAttribute("mode") });
      }
    }
  }
  return edges;
}
