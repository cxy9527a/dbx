<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, RefreshCw, Wrench } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import { buildSqlServerIndexMaintenanceSql, parseSqlServerIndexRows, sqlServerIndexFragmentationSql, sqlServerIndexRecommendation, SQLSERVER_INDEX_SMALL_TABLE_PAGES, type SqlServerIndexAction, type SqlServerIndexRow } from "@/lib/database/sqlServerIndexMaintenance";
import { useConnectionStore } from "@/stores/connectionStore";

const { t } = useI18n();
const connectionStore = useConnectionStore();

const open = defineModel<boolean>("open", { default: false });
const props = defineProps<{ connectionId: string; database: string; schema?: string; table: string }>();

const loading = ref(false);
const running = ref(false);
const error = ref("");
const rows = ref<SqlServerIndexRow[]>([]);
let loadToken = 0;

const readOnly = computed(() => connectionIsEffectivelyReadOnly(connectionStore.getConfig(props.connectionId)));
const recommendations = computed(() =>
  rows.value.flatMap((row) => {
    const action = sqlServerIndexRecommendation(row);
    return action ? [{ row, action }] : [];
  }),
);
onBeforeUnmount(() => ++loadToken);

watch(
  () => [open.value, props.connectionId, props.database, props.schema, props.table] as const,
  ([isOpen]) => {
    if (!isOpen || !props.connectionId || !props.table) {
      loadToken += 1;
      return;
    }
    void load();
  },
  { immediate: true },
);

async function load() {
  const token = ++loadToken;
  loading.value = true;
  rows.value = [];
  error.value = "";
  try {
    const result = await api.executeQuery(props.connectionId, props.database, sqlServerIndexFragmentationSql(props.schema, props.table), undefined, undefined, { maxRows: 500, pageSize: 500 });
    if (token !== loadToken) return;
    if (result.error || result.execution_error) throw result.error || new Error(t("backendErrors.unknown"));
    rows.value = parseSqlServerIndexRows(result);
  } catch (e: any) {
    if (token === loadToken) error.value = translateBackendError(t, e);
  } finally {
    if (token === loadToken) loading.value = false;
  }
}

async function run(targets: { row: SqlServerIndexRow; action: SqlServerIndexAction }[]) {
  const { connectionId, database, schema, table } = props;
  const connection = connectionStore.getConfig(connectionId);
  if (!connection || !open.value || running.value || loading.value || readOnly.value || !targets.length) return;
  const statements: string[] = [];
  for (const { row, action } of targets) {
    if (!rows.value.includes(row) || row.tableName !== table || (schema && row.schemaName !== schema)) return;
    const sql = buildSqlServerIndexMaintenanceSql(row, action);
    if (!sql) return;
    if (!statements.includes(sql)) statements.push(sql);
  }
  const token = loadToken;
  const fingerprint = connectionConfigFingerprint(connection);
  const revision = connectionStore.connectionStateRevision(connectionId);
  const current = () => {
    const config = connectionStore.getConfig(connectionId);
    return (
      token === loadToken &&
      open.value &&
      props.connectionId === connectionId &&
      props.database === database &&
      props.schema === schema &&
      props.table === table &&
      config?.db_type === "sqlserver" &&
      connectionStore.connectionStateRevision(connectionId) === revision &&
      connectionConfigFingerprint(config) === fingerprint &&
      !connectionIsEffectivelyReadOnly(config)
    );
  };
  running.value = true;
  error.value = "";
  try {
    const applied = await executeWithProductionContextGuard({
      connection,
      database,
      source: t("sqlServerIndexMaintenance.title", { table }),
      reviewText: statements.join("\n"),
      execute: async () => {
        for (const sql of statements) {
          if (!current()) return false;
          const result = await api.executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 1, pageSize: 1 });
          if (result.error || result.execution_error) throw result.error || new Error(t("backendErrors.unknown"));
        }
        return true;
      },
    });
    if (applied && current()) await load();
  } catch (cause) {
    if (token === loadToken) {
      rows.value = [];
      error.value = translateBackendError(t, cause);
    }
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[86vh] border border-border !bg-background-solid text-foreground shadow-2xl !backdrop-blur-none sm:max-w-[820px]">
      <DialogHeader>
        <DialogTitle>{{ t("sqlServerIndexMaintenance.title", { table: props.table }) }}</DialogTitle>
      </DialogHeader>

      <div class="grid gap-3">
        <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Button variant="ghost" size="sm" class="gap-1.5" :disabled="loading || running" @click="load">
            <RefreshCw class="h-3.5 w-3.5" />
            {{ t("common.refresh") }}
          </Button>
          <Button size="sm" class="gap-1.5" :disabled="!recommendations.length || loading || running || readOnly" @click="run(recommendations)">
            <Wrench class="h-3.5 w-3.5" />
            {{ t("sqlServerIndexMaintenance.runRecommended", { count: recommendations.length }) }}
          </Button>
          <span>{{ t("sqlServerIndexMaintenance.guidance", { pages: SQLSERVER_INDEX_SMALL_TABLE_PAGES }) }}</span>
        </div>

        <p v-if="readOnly" class="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">{{ t("sqlServerIndexMaintenance.readOnlyHint") }}</p>
        <p v-if="error" class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{{ t("sqlServerIndexMaintenance.failed", { message: error }) }}</p>

        <div class="relative max-h-[52vh] overflow-auto rounded-md border">
          <div v-if="loading || running" class="absolute inset-0 z-10 flex items-center justify-center bg-background/60 text-sm text-muted-foreground">
            <Loader2 class="mr-2 h-4 w-4 animate-spin" />
            {{ running ? t("sqlServerIndexMaintenance.running") : t("sqlServerIndexMaintenance.loading") }}
          </div>
          <table class="w-full table-fixed border-collapse text-xs">
            <thead class="sticky top-0 bg-muted text-left">
              <tr>
                <th class="px-2 py-1.5 font-medium">{{ t("sqlServerIndexMaintenance.colIndex") }}</th>
                <th class="w-[110px] px-2 py-1.5 font-medium">{{ t("sqlServerIndexMaintenance.colType") }}</th>
                <th class="w-[90px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerIndexMaintenance.colFragmentation") }}</th>
                <th class="w-[80px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerIndexMaintenance.colPages") }}</th>
                <th class="w-[210px] px-2 py-1.5 font-medium">{{ t("sqlServerIndexMaintenance.colAction") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.indexId" class="border-t align-middle">
                <td class="truncate px-2 py-1 font-mono text-[11px]" :title="row.indexName">{{ row.indexName }}</td>
                <td class="truncate px-2 py-1 text-muted-foreground">{{ row.typeDesc }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ row.fragmentationPercent.toFixed(2) }}%</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ row.pageCount }}</td>
                <td class="px-2 py-1">
                  <div class="flex items-center gap-1">
                    <Button size="sm" variant="outline" class="h-6 px-1.5 text-[11px]" :disabled="running || readOnly" @click="run([{ row, action: 'REBUILD' }])">
                      {{ t("sqlServerIndexMaintenance.rebuild") }}
                    </Button>
                    <Button size="sm" variant="outline" class="h-6 px-1.5 text-[11px]" :disabled="running || readOnly" @click="run([{ row, action: 'REORGANIZE' }])">
                      {{ t("sqlServerIndexMaintenance.reorganize") }}
                    </Button>
                    <Button size="sm" variant="ghost" class="h-6 px-1.5 text-[11px]" :disabled="running || readOnly" @click="run([{ row, action: 'UPDATE_STATISTICS' }])">
                      {{ t("sqlServerIndexMaintenance.updateStatistics") }}
                    </Button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="!loading && !rows.length" class="px-3 py-3 text-xs text-muted-foreground">{{ t("sqlServerIndexMaintenance.empty") }}</p>
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
