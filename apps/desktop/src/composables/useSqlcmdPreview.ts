import { useI18n } from "vue-i18n";
import { useToast } from "@/composables/useToast";
import { readExternalSqlFileSnapshot } from "@/lib/backend/api";
import { isWindows } from "@/lib/backend/platform";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { getParentDirectory } from "@/lib/export/exportPath";
import { expandSqlcmdScript } from "@/lib/sql/sqlcmdPreview";
import { externalSqlEditorMaxBytes, queryTabExternalFilePath, readBrowserSqlFile, sqlFileTitleFromPath } from "@/lib/sql/sqlFileOpen";
import { expandSqlVariables } from "@/lib/sql/sqlVariables";
import { resolveSqlVariableSyntaxToggles } from "@/lib/sql/sqlVariableSyntax";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

function chooseBrowserIncludes(): Promise<File[]> {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  if ("webkitdirectory" in input) input.webkitdirectory = true;
  return new Promise((resolve) => {
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

function includeReader(externalPath: string | undefined, maxBytes: number, checkTarget: () => void) {
  const key = (path: string) => (isWindows() ? path.toLowerCase() : path);
  let browserFiles: Map<string, File> | undefined;
  let base = externalPath ? getParentDirectory(externalPath).replaceAll("\\", "/").replace(/\/?$/, "/") : undefined;
  return async (relative: string) => {
    checkTarget();
    if (isTauriRuntime()) {
      // A grant for the entry script does not grant its siblings. Read only the exact file returned by the native picker.
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({ multiple: false, title: `SQLCMD :r ${relative}`, defaultPath: base ? base + relative : undefined });
      checkTarget();
      if (typeof selected !== "string") throw new Error("No include file selected");
      const full = selected.replaceAll("\\", "/");
      if (!key(full).endsWith("/" + key(relative)) || (base && key(full) !== key(base + relative))) throw new Error(`Select ${base ?? ""}${relative} in the script working folder`);
      base ??= full.slice(0, -relative.length);
      return (await readExternalSqlFileSnapshot(selected, maxBytes, "auto")).content;
    }
    if (!browserFiles) {
      const selected = await chooseBrowserIncludes();
      checkTarget();
      if (!selected.length) throw new Error("No include folder or files selected");
      browserFiles = new Map();
      for (const file of selected) {
        // webkitRelativePath includes the selected folder's own name.
        const path = file.webkitRelativePath ? file.webkitRelativePath.split("/").slice(1).join("/") : file.name;
        if (browserFiles.has(key(path))) throw new Error(`Ambiguous file name in the selected folder: ${path}`);
        browserFiles.set(key(path), file);
      }
    }
    const file = browserFiles.get(key(relative));
    if (!file) throw new Error("File is missing from the selected working folder");
    return readBrowserSqlFile(file, maxBytes);
  };
}

export function useSqlcmdPreview() {
  const { t } = useI18n();
  const { toast } = useToast();
  const queries = useQueryStore();
  const connections = useConnectionStore();
  const settings = useSettingsStore();

  return async function previewSqlcmd(tabId: string, script: string) {
    try {
      const tab = queries.tabs.find((item) => item.id === tabId);
      const config = tab && connections.getConfig(tab.connectionId);
      if (!tab || tab.mode !== "query" || tab.sourceView || tab.objectSource || tab.ddlViewer || !config || effectiveDatabaseTypeForConnection(config) !== "sqlserver") throw new Error(t("editor.sqlcmdTargetChanged"));
      const { connectionId, database, schema, catalog } = tab;
      const revision = connections.connectionStateRevision(connectionId);
      const connected = connections.connectedIds.has(connectionId);
      const externalPath = queryTabExternalFilePath(tab);
      const checkTarget = () => {
        if (
          !queries.tabs.includes(tab) ||
          tab.connectionId !== connectionId ||
          tab.database !== database ||
          tab.schema !== schema ||
          tab.catalog !== catalog ||
          connections.getConfig(connectionId) !== config ||
          !connections.isCurrentConnectionStateRevision(connectionId, revision) ||
          (connected && !connections.connectedIds.has(connectionId))
        )
          throw new Error(t("editor.sqlcmdTargetChanged"));
      };
      const maxBytes = externalSqlEditorMaxBytes(settings.editorSettings.externalSqlEditorMaxMb);
      const sourceName = externalPath ? sqlFileTitleFromPath(externalPath) : tab.title;
      const expanded = await expandSqlcmdScript(script, {
        source: sourceName,
        sourceRelativePath: isTauriRuntime() && externalPath ? sourceName : undefined,
        caseInsensitivePaths: isWindows(),
        maxChars: maxBytes,
        readInclude: includeReader(externalPath, maxBytes, checkTarget),
      });
      checkTarget();
      const { atSet } = resolveSqlVariableSyntaxToggles(settings.editorSettings.sqlVariableSyntaxOverrides, config.db_type, settings.editorSettings.sqlVariableSubstitutionEnabled);
      const sql = expanded.replace(/\r\n?/g, "\n");
      const prepared = atSet ? expandSqlVariables(sql, { databaseType: "sqlserver" }).sql : sql;
      queries.createTab(connectionId, database, t("editor.sqlcmdPreviewTitle", { title: tab.title }), "query", schema, prepared, catalog, { forceNew: true, insertAfterActive: true, schemaQualifiesSql: tab.schemaQualifiesSql });
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 8000);
    }
  };
}
