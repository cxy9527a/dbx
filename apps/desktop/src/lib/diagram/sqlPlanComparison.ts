import type { ExplainPlanNode } from "./explainPlan";

export interface SqlPlanDifference {
  path: string;
  status: "added" | "removed" | "changed" | "unchanged";
  before?: ExplainPlanNode;
  after?: ExplainPlanNode;
}

// Keep decimal precision (actual row counts need not fit in a JS safe integer).
function metric(value?: string): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const parts = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!parts || !(parts[2] || parts[3])) return text;
  const fraction = parts[3] || "";
  const digits = (parts[2] + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const exponent = BigInt(parts[4] || "0") + BigInt(digits.length - end - fraction.length);
  return `${parts[1] === "-" ? "-" : ""}${digits.slice(0, end)}e${exponent}`;
}

function sameDetail(left: string, right: string): boolean {
  if (left === right) return true;
  const numericDetail = /^((?:Estimated|Actual) [^:]+):\s*(\S+)( ms)?$/;
  const a = numericDetail.exec(left);
  const b = numericDetail.exec(right);
  return !!a && !!b && a[1] === b[1] && a[3] === b[3] && metric(a[2]) === metric(b[2]);
}

function sameOperator(a: ExplainPlanNode, b: ExplainPlanNode): boolean {
  return (
    a.nodeType === b.nodeType &&
    a.relation === b.relation &&
    a.index === b.index &&
    metric(a.cost) === metric(b.cost) &&
    metric(a.rows) === metric(b.rows) &&
    metric(a.width) === metric(b.width) &&
    a.details.length === b.details.length &&
    a.details.every((detail, i) => sameDetail(detail, b.details[i]))
  );
}

/** Preorder comparison of the roots of one selected statement on each side. */
export function compareSqlPlanOperators(before: readonly ExplainPlanNode[], after: readonly ExplainPlanNode[]): SqlPlanDifference[] {
  const result: SqlPlanDifference[] = [];
  const stack: { path: string; left?: ExplainPlanNode; right?: ExplainPlanNode }[] = [];
  function pushChildren(prefix: string, left: readonly ExplainPlanNode[], right: readonly ExplainPlanNode[]) {
    for (let i = Math.max(left.length, right.length) - 1; i >= 0; i--) {
      stack.push({ path: prefix + (i + 1), left: left[i], right: right[i] });
    }
  }
  pushChildren("", before, after);
  while (stack.length) {
    const { path, left, right } = stack.pop()!;
    if (!left) result.push({ path, status: "added", after: right });
    else if (!right) result.push({ path, status: "removed", before: left });
    else result.push({ path, status: sameOperator(left, right) ? "unchanged" : "changed", before: left, after: right });
    pushChildren(path + ".", left?.children ?? [], right?.children ?? []);
  }
  return result;
}

type Statement = { text: string; queryHash: string };

export function preferredSqlPlanStatement(before: Statement, candidates: readonly Statement[]): number {
  const hash = before.queryHash.trim().toLowerCase();
  const text = before.text.trim();
  const hashMatches: number[] = [];
  const textMatches: number[] = [];
  const bothMatches: number[] = [];
  candidates.forEach((candidate, index) => {
    const sameHash = hash !== "" && hash === candidate.queryHash.trim().toLowerCase();
    if (sameHash) hashMatches.push(index);
    if (text !== "" && text === candidate.text.trim()) {
      textMatches.push(index);
      if (sameHash) bothMatches.push(index);
    }
  });
  if (hashMatches.length === 1) return hashMatches[0];
  const matches = hashMatches.length ? bothMatches : textMatches;
  return matches.length === 1 ? matches[0] : -1;
}
