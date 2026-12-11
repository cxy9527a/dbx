import { analyzeSqlEditor } from "@/lib/backend/api";
import { buildSqlParserErrorDiagnostic, sqlServerBatchRanges, sqlTextPositionToOffset } from "@/lib/sql/semantic/diagnostics";

type Range = { from: number; to: number };
type ParseIssue = { kind: "unverified"; message?: string; offset?: number };
type ParseResult = ParseIssue | { kind: "parsed" | "empty" } | undefined;

// Execution joins disjoint selections with a newline. Keep the original ranges to locate parser errors across the gaps.
function documentOffset(ranges: readonly Range[], offset: number): number {
  for (const { from, to } of ranges) {
    if (offset <= to - from) return from + offset;
    offset -= to - from + 1;
  }
  return ranges[ranges.length - 1]!.to;
}

export async function parseSqlServerEditor(document: string, selection: readonly Range[], isCurrent: () => boolean): Promise<ParseResult> {
  const ranges = selection.filter(({ from, to }) => from < to).sort((a, b) => a.from - b.from);
  if (!ranges.length) ranges.push({ from: 0, to: document.length });
  const script = ranges.map(({ from, to }) => document.slice(from, to)).join("\n");
  const batches = sqlServerBatchRanges(script).filter((batch) => batch.sql.trim());
  if (!batches.length) return { kind: "empty" };

  let firstIssue: ParseIssue | undefined;
  for (const batch of batches) {
    if (!isCurrent()) return;
    try {
      const result = await analyzeSqlEditor(batch.sql, "sqlserver");
      if (!isCurrent()) return;
      if (!Array.isArray(result?.syntax)) return firstIssue ?? { kind: "unverified" };
      if (firstIssue || (result.references && !result.parserError && !result.syntax.length)) continue;
      const diagnostic = result.syntax[0] ?? buildSqlParserErrorDiagnostic(result.parserError, batch.sql);
      const span = diagnostic?.span;
      const relative = span && sqlTextPositionToOffset(batch.sql, span.start_line, span.start_column - 1);
      const message = diagnostic?.message || result.parserError;
      firstIssue = {
        kind: "unverified",
        // The parser's message can include a second, batch-relative position.
        message: relative != null ? message?.replace(/\s+at Line:\s*\d+,\s*Column:\s*\d+\s*$/i, "") : message,
        offset: relative != null ? documentOffset(ranges, batch.from + relative) : undefined,
      };
    } catch (error) {
      if (!isCurrent()) return;
      return firstIssue ?? { kind: "unverified", message: error instanceof Error ? error.message : String(error) };
    }
  }
  return firstIssue ?? { kind: "parsed" };
}
