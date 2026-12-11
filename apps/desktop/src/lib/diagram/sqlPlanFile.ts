import { downloadBinaryCellPayload } from "@/lib/dataGrid/binaryCellDownload";
import { parseSqlServerPlanStatements, SqlPlanComplexityError, type SqlServerPlanStatement } from "./explainPlan";

export interface SqlPlanFile {
  name: string;
  bytes: Uint8Array;
  xml: string;
  statements: SqlServerPlanStatement[];
}

export class SqlPlanFileError extends Error {
  constructor(readonly code: "invalid" | "size" | "encoding" | "complexity" | "read") {
    super(code);
  }
}

export const MAX_SQL_PLAN_FILE_BYTES = 16 * 1024 * 1024;

function declaredEncoding(xml: string): string | undefined {
  return /^\uFEFF?<\?xml\s+[^?]*?\bencoding\s*=\s*(['"])([^'"]+)\1/i.exec(xml)?.[2].toLowerCase();
}

function decodeXml(bytes: Uint8Array): string {
  const [a, b, c, d] = bytes;
  if ((a === 0xff && b === 0xfe && c === 0 && d === 0) || (a === 0 && b === 0 && c === 0xfe && d === 0xff)) throw new SqlPlanFileError("encoding");
  const encoding = (a === 0xff && b === 0xfe) || (b === 0 && a !== 0) ? "utf-16le" : (a === 0xfe && b === 0xff) || (a === 0 && b !== 0) ? "utf-16be" : "utf-8";
  let xml: string;
  try {
    xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new SqlPlanFileError("encoding");
  }
  const declared = declaredEncoding(xml);
  if (declared && declared !== encoding && !(declared === "utf-16" && encoding !== "utf-8")) throw new SqlPlanFileError("encoding");
  return xml;
}

export async function readSqlPlanFile(file: File): Promise<SqlPlanFile> {
  if (file.size > MAX_SQL_PLAN_FILE_BYTES) throw new SqlPlanFileError("size");
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new SqlPlanFileError("read");
  }
  const xml = decodeXml(bytes);
  try {
    return { name: file.name, bytes, xml, statements: parseSqlServerPlanStatements(xml, true) };
  } catch (error) {
    throw new SqlPlanFileError(error instanceof SqlPlanComplexityError ? "complexity" : "invalid");
  }
}

function encodeXml(xml: string): Uint8Array {
  const encoding = declaredEncoding(xml);
  if (!encoding || encoding === "utf-8") return new TextEncoder().encode(xml);
  if (!["utf-16", "utf-16le", "utf-16be"].includes(encoding)) throw new SqlPlanFileError("encoding");
  const text = xml.replace(/^\uFEFF/, "");
  const bytes = new Uint8Array(2 + text.length * 2);
  const view = new DataView(bytes.buffer);
  const littleEndian = encoding !== "utf-16be";
  view.setUint16(0, 0xfeff, littleEndian);
  for (let i = 0; i < text.length; i++) view.setUint16(2 + i * 2, text.charCodeAt(i), littleEndian);
  return bytes;
}

export async function saveSqlPlanFile(xml: string, originalBytes?: Uint8Array, fileName?: string): Promise<boolean> {
  const name = fileName?.split(/[\\/]/).pop() || "execution-plan.sqlplan";
  const result = await downloadBinaryCellPayload({ data: originalBytes ?? encodeXml(xml), extension: "sqlplan", mimeType: "application/xml" }, /\.sqlplan$/i.test(name) ? name : `${name}.sqlplan`);
  return result.kind !== "cancelled";
}
