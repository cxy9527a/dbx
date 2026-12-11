import { updateSqlServerBatchScanState, type SqlServerBatchScanState } from "@/lib/sql/semantic/diagnostics";
import { MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES } from "@/lib/sql/sqlFileOpen";

interface SqlcmdPreviewOptions {
  source: string;
  sourceRelativePath?: string;
  readInclude: (relativePath: string) => Promise<string>;
  caseInsensitivePaths?: boolean;
  maxChars?: number;
}

function argument(text: string): string {
  if (/^[^\s"]+$/.test(text)) return text;
  if (/^"(?:[^"]|"")*"$/.test(text)) return text.slice(1, -1).replaceAll('""', '"');
  throw new Error("Expected one SQLCMD argument. Enclose spaces in double quotes and double embedded quotes.");
}

function relativeIncludePath(path: string): string {
  const slashed = path.replaceAll("\\", "/");
  const parts: string[] = [];
  if (slashed.startsWith("/") || /[:\u0000-\u001f]/.test(slashed)) throw new Error(`Expected a local path relative to the SQLCMD working folder: ${path}`);
  for (const part of slashed.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (!parts.pop()) throw new Error(`Include is outside the SQLCMD working folder: ${path}`);
  }
  if (!parts.length) throw new Error("Expected an include file name after :r");
  return parts.join("/");
}

// sqlcmd also recognizes these legacy commands without the leading colon.
const commandStart = /^\s*(:[^\s]*|!!|(?:ED|RESET|QUIT|EXIT)(?=\s|\(|$))/i;

export async function expandSqlcmdScript(script: string, options: SqlcmdPreviewOptions): Promise<string> {
  const variables = new Map<string, string>();
  const files = new Map<string, string>();
  const pathKey = (path: string) => (options.caseInsensitivePaths ? path.toLowerCase() : path);
  const active = new Set(options.sourceRelativePath ? [pathKey(options.sourceRelativePath)] : []);
  const scan: SqlServerBatchScanState = { blockCommentDepth: 0, quote: "none" };
  const output: string[] = [];
  const limit = options.maxChars ?? MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES;
  let processed = 0;
  let includes = 0;

  function checkSize(chars: number) {
    if (processed + chars > limit) throw new Error(`SQLCMD preview exceeds the editor limit of ${limit} characters`);
  }

  function substitute(text: string): string {
    let length = text.length;
    checkSize(length);
    return text.replace(/\$\(([^)]*)(\)|$)/g, (_token, name: string, close: string) => {
      if (!close) throw new Error("Unclosed SQLCMD variable reference");
      const value = variables.get(name.toUpperCase());
      if (value === undefined) throw new Error(`Unknown SQLCMD variable $(${name})`);
      length += value.length - _token.length;
      checkSize(length);
      return value;
    });
  }

  async function visit(text: string, source: string, depth: number) {
    let lineNumber = 0;
    try {
      for (const match of text.replace(/^\uFEFF/, "").matchAll(/([^\r\n]*)(\r\n|[\r\n]|$)/g)) {
        if (!match[0]) break;
        lineNumber++;
        const [, line, eol] = match;
        const atCommandBoundary = scan.quote === "none" && scan.blockCommentDepth === 0;
        const command = atCommandBoundary ? commandStart.exec(line) : null;
        if (command) {
          const args = line.slice(command[0].length).trim();
          switch (command[1].toLowerCase()) {
            case ":setvar": {
              const declaration = /^(\S+)(?:\s+(.+))?$/.exec(args);
              if (!declaration || /["()]/.test(declaration[1])) throw new Error("Expected :setvar name [value]");
              const name = declaration[1].toUpperCase();
              if (declaration[2] === undefined) variables.delete(name);
              else {
                const value = substitute(argument(declaration[2]));
                processed += value.length;
                variables.set(name, value);
              }
              break;
            }
            case ":r": {
              const path = relativeIncludePath(substitute(argument(args)));
              const key = pathKey(path);
              if (active.has(key)) throw new Error(`Circular SQLCMD include: ${path}`);
              if (++includes > 256 || depth >= 16) throw new Error("SQLCMD preview exceeds 256 includes or 16 nested levels");
              if (!files.has(key)) {
                try {
                  files.set(key, await options.readInclude(path));
                } catch (error) {
                  throw new Error(`Cannot include ${path}: ${error instanceof Error ? error.message : String(error)}`);
                }
              }
              active.add(key);
              const before = output.length;
              await visit(files.get(key)!, path, depth + 1);
              active.delete(key);
              if (eol && output.length > before && !/[\r\n]$/.test(output[output.length - 1])) {
                checkSize(eol.length);
                output.push(eol);
                processed += eol.length;
              }
              break;
            }
            default:
              throw new Error(`Unsupported SQLCMD directive ${command[1]}`);
          }
          continue;
        }
        const expanded = substitute(line);
        const generatedCommand = expanded !== line && atCommandBoundary && commandStart.exec(expanded);
        if (generatedCommand) throw new Error(`Unsupported SQLCMD directive from variable expansion: ${generatedCommand[1]}`);
        checkSize(expanded.length + eol.length);
        output.push(expanded + eol);
        processed += expanded.length + eol.length;
        updateSqlServerBatchScanState(expanded, scan);
      }
    } catch (error) {
      throw new Error(`${source}:${lineNumber}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await visit(script, options.source, 0);
  return output.join("");
}
