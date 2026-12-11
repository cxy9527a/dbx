<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { filterSqlServerErrorLogEntries, parseSqlServerErrorLogArchives, parseSqlServerErrorLogEntries, sqlServerErrorLogListSql, sqlServerErrorLogSql, type SqlServerErrorLogArchive, type SqlServerErrorLogEntry, type SqlServerErrorLogType } from "@/lib/database/sqlServerErrorLog";

const { t } = useI18n();

const open = defineModel<boolean>("open", { default: false });
const props = defineProps<{ connectionId: string }>();

const logType = ref<SqlServerErrorLogType>(1);
const archives = ref<SqlServerErrorLogArchive[]>([]);
const selectedFile = ref(0);
const entries = ref<SqlServerErrorLogEntry[]>([]);
const filter = ref("");
const loading = ref<"archives" | "entries" | null>(null);
const error = ref("");
let loadToken = 0;

const visibleEntries = computed(() => filterSqlServerErrorLogEntries(entries.value, filter.value));

watch(
  () => [open.value, props.connectionId, logType.value] as const,
  ([isOpen]) => {
    if (!isOpen || !props.connectionId) {
      loadToken += 1;
      return;
    }
    void loadArchives();
  },
  { immediate: true },
);

watch(selectedFile, () => {
  if (open.value) void loadEntries();
});

async function loadArchives() {
  const token = ++loadToken;
  loading.value = "archives";
  archives.value = [];
  entries.value = [];
  error.value = "";
  try {
    const result = await api.executeQuery(props.connectionId, "master", sqlServerErrorLogListSql(logType.value), undefined, undefined, { maxRows: 100, pageSize: 100 });
    if (token !== loadToken) return;
    if (result.error || result.execution_error) throw result.error || new Error(t("backendErrors.unknown"));
    archives.value = parseSqlServerErrorLogArchives(result);
    const firstFile = archives.value[0]?.fileNumber;
    if (firstFile === undefined) return;
    if (selectedFile.value === firstFile) await loadEntries();
    else selectedFile.value = firstFile;
  } catch (e: any) {
    if (token === loadToken) error.value = translateBackendError(t, e);
  } finally {
    if (token === loadToken) loading.value = null;
  }
}

async function loadEntries() {
  const sql = sqlServerErrorLogSql(selectedFile.value, logType.value);
  if (!sql) return;
  const token = ++loadToken;
  loading.value = "entries";
  entries.value = [];
  error.value = "";
  try {
    const result = await api.executeQuery(props.connectionId, "master", sql, undefined, undefined, { maxRows: 20000, pageSize: 20000 });
    if (token !== loadToken) return;
    if (result.error || result.execution_error) throw result.error || new Error(t("backendErrors.unknown"));
    entries.value = parseSqlServerErrorLogEntries(result);
  } catch (e) {
    if (token === loadToken) error.value = translateBackendError(t, e);
  } finally {
    if (token === loadToken) loading.value = null;
  }
}

function archiveLabel(archive: SqlServerErrorLogArchive): string {
  return archive.fileNumber === 0 ? t("sqlServerErrorLog.current") : t("sqlServerErrorLog.archive", { number: archive.fileNumber });
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[88vh] border border-border !bg-background-solid text-foreground shadow-2xl !backdrop-blur-none sm:max-w-[900px]">
      <DialogHeader>
        <DialogTitle>{{ t("sqlServerErrorLog.title") }}</DialogTitle>
      </DialogHeader>

      <div class="grid gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <Button :variant="logType === 1 ? 'default' : 'outline'" size="sm" @click="logType = 1">{{ t("sqlServerErrorLog.server") }}</Button>
          <Button :variant="logType === 2 ? 'default' : 'outline'" size="sm" @click="logType = 2">{{ t("sqlServerErrorLog.agent") }}</Button>
          <Input v-model="filter" class="h-8 w-64 text-xs" :placeholder="t('sqlServerErrorLog.filterPlaceholder')" />
          <span class="text-xs text-muted-foreground">{{ t("sqlServerErrorLog.entryCount", { count: visibleEntries.length }) }}</span>
          <Button variant="ghost" size="sm" class="ml-auto gap-1.5" :disabled="!!loading" @click="loadArchives">
            <RefreshCw class="h-3.5 w-3.5" />
            {{ t("common.refresh") }}
          </Button>
        </div>

        <p v-if="error" class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{{ t("sqlServerErrorLog.loadFailed", { message: error }) }}</p>

        <div class="grid min-h-0 gap-3 sm:grid-cols-[190px_minmax(0,1fr)]">
          <div class="max-h-[54vh] overflow-y-auto rounded-md border">
            <div v-if="loading === 'archives'" class="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground"><Loader2 class="h-3.5 w-3.5 animate-spin" />{{ t("sqlServerErrorLog.loading") }}</div>
            <button
              v-for="archive in archives"
              :key="archive.fileNumber"
              type="button"
              class="flex w-full flex-col gap-0.5 border-b px-3 py-2 text-left text-xs last:border-b-0 hover:bg-muted/60"
              :class="archive.fileNumber === selectedFile ? 'bg-muted font-medium' : ''"
              @click="selectedFile = archive.fileNumber"
            >
              <span>{{ archiveLabel(archive) }}</span>
              <span class="truncate text-muted-foreground">{{ archive.date }}</span>
            </button>
            <p v-if="!error && loading !== 'archives' && !archives.length" class="px-3 py-2 text-xs text-muted-foreground">{{ t("sqlServerErrorLog.empty") }}</p>
          </div>

          <div class="relative max-h-[54vh] overflow-auto rounded-md border">
            <div v-if="loading === 'entries'" class="absolute inset-0 z-10 flex items-center justify-center bg-background/60 text-sm text-muted-foreground"><Loader2 class="mr-2 h-4 w-4 animate-spin" />{{ t("sqlServerErrorLog.loading") }}</div>
            <table class="w-full table-fixed border-collapse text-xs">
              <thead class="sticky top-0 bg-muted text-left">
                <tr>
                  <th class="w-[170px] px-2 py-1.5 font-medium">{{ t("sqlServerErrorLog.colTime") }}</th>
                  <th class="w-[90px] px-2 py-1.5 font-medium">{{ t(logType === 2 ? "sqlServerErrorLog.colLevel" : "sqlServerErrorLog.colProcess") }}</th>
                  <th class="px-2 py-1.5 font-medium">{{ t("sqlServerErrorLog.colText") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(entry, index) in visibleEntries" :key="index" class="border-t align-top">
                  <td class="px-2 py-1 font-mono text-[11px] text-muted-foreground">{{ entry.timestamp }}</td>
                  <td class="truncate px-2 py-1 font-mono text-[11px] text-muted-foreground">{{ entry.process }}</td>
                  <td class="whitespace-pre-wrap break-words px-2 py-1 font-mono text-[11px]">{{ entry.text }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="!error && !loading && !visibleEntries.length" class="px-3 py-3 text-xs text-muted-foreground">{{ t("sqlServerErrorLog.empty") }}</p>
          </div>
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
