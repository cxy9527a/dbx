<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import SqlServerDeadlockGraph from "./SqlServerDeadlockGraph.vue";
import { parseSqlServerFileIoStats, parseSqlServerTopCachedQueries, parseSqlServerWaitStats, sqlServerFileIoStatsSql, sqlServerTopCachedQueriesSql, sqlServerWaitStatsSql, type SqlServerCachedQuery, type SqlServerFileIoStat, type SqlServerWaitStat } from "@/lib/database/sqlServerPerformance";

const { t } = useI18n();

const open = defineModel<boolean>("open", { default: false });
const props = defineProps<{ connectionId: string }>();

type Tab = "io" | "queries" | "waits" | "deadlocks";
const tab = ref<Tab>("io");
const deadlocks = ref<InstanceType<typeof SqlServerDeadlockGraph>>();
const fileIo = ref<SqlServerFileIoStat[]>([]);
const queries = ref<SqlServerCachedQuery[]>([]);
const waits = ref<SqlServerWaitStat[]>([]);
const loading = ref(false);
const error = ref("");
let loadToken = 0;

watch(
  () => [open.value, props.connectionId] as const,
  ([isOpen]) => {
    if (!isOpen || !props.connectionId) {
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
  error.value = "";
  try {
    const options = { maxRows: 200, pageSize: 200 } as const;
    const [ioResult, queriesResult, waitsResult] = await Promise.all([
      api.executeQuery(props.connectionId, "master", sqlServerFileIoStatsSql(), undefined, undefined, options),
      api.executeQuery(props.connectionId, "master", sqlServerTopCachedQueriesSql(), undefined, undefined, options),
      api.executeQuery(props.connectionId, "master", sqlServerWaitStatsSql(), undefined, undefined, options),
    ]);
    if (token !== loadToken) return;
    fileIo.value = parseSqlServerFileIoStats(ioResult);
    queries.value = parseSqlServerTopCachedQueries(queriesResult);
    waits.value = parseSqlServerWaitStats(waitsResult);
  } catch (e: any) {
    if (token === loadToken) error.value = translateBackendError(t, e);
  } finally {
    if (token === loadToken) loading.value = false;
  }
}

function mb(value: number): string {
  return (value / 1024 / 1024).toFixed(1);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[88vh] border border-border !bg-background-solid text-foreground shadow-2xl !backdrop-blur-none sm:max-w-[960px]">
      <DialogHeader>
        <DialogTitle>{{ t("sqlServerPerformance.title") }}</DialogTitle>
      </DialogHeader>

      <div class="grid gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <Button :variant="tab === 'io' ? 'default' : 'outline'" size="sm" @click="tab = 'io'">{{ t("sqlServerPerformance.tabIo") }}</Button>
          <Button :variant="tab === 'queries' ? 'default' : 'outline'" size="sm" @click="tab = 'queries'">{{ t("sqlServerPerformance.tabQueries") }}</Button>
          <Button :variant="tab === 'waits' ? 'default' : 'outline'" size="sm" @click="tab = 'waits'">{{ t("sqlServerPerformance.tabWaits") }}</Button>
          <Button :variant="tab === 'deadlocks' ? 'default' : 'outline'" size="sm" @click="tab = 'deadlocks'">{{ t("sqlServerPerformance.deadlocks") }}</Button>
          <Button variant="ghost" size="sm" class="ml-auto gap-1.5" :disabled="tab === 'deadlocks' ? deadlocks?.loading : loading" @click="tab === 'deadlocks' ? deadlocks?.refresh() : load()">
            <RefreshCw class="h-3.5 w-3.5" />
            {{ t("common.refresh") }}
          </Button>
        </div>

        <p v-if="error && tab !== 'deadlocks'" class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{{ t("sqlServerPerformance.failed", { message: error }) }}</p>

        <div class="relative max-h-[58vh] min-h-[240px] overflow-auto rounded-md border">
          <div v-if="loading && tab !== 'deadlocks'" class="absolute inset-0 z-10 flex items-center justify-center bg-background/60 text-sm text-muted-foreground">
            <Loader2 class="mr-2 h-4 w-4 animate-spin" />
            {{ t("sqlServerPerformance.loading") }}
          </div>

          <SqlServerDeadlockGraph v-if="tab === 'deadlocks'" ref="deadlocks" :connection-id="connectionId" />
          <table v-else-if="tab === 'io'" class="w-full table-fixed border-collapse text-xs">
            <thead class="sticky top-0 bg-muted text-left">
              <tr>
                <th class="w-[130px] px-2 py-1.5 font-medium">{{ t("sqlServerPerformance.colDatabase") }}</th>
                <th class="w-[150px] px-2 py-1.5 font-medium">{{ t("sqlServerPerformance.colFile") }}</th>
                <th class="w-[90px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colReads") }}</th>
                <th class="w-[90px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colWrites") }}</th>
                <th class="w-[100px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colReadMb") }}</th>
                <th class="w-[100px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colWriteMb") }}</th>
                <th class="w-[90px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colReadMs") }}</th>
                <th class="w-[90px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colWriteMs") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="file in fileIo" :key="`${file.databaseName}:${file.fileName}`" class="border-t">
                <td class="truncate px-2 py-1" :title="file.databaseName">{{ file.databaseName }}</td>
                <td class="truncate px-2 py-1 font-mono text-[11px]" :title="file.physicalName">{{ file.fileName }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ file.reads }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ file.writes }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ mb(file.bytesRead) }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ mb(file.bytesWritten) }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ file.avgReadMs }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ file.avgWriteMs }}</td>
              </tr>
            </tbody>
          </table>

          <table v-else-if="tab === 'queries'" class="w-full table-fixed border-collapse text-xs">
            <thead class="sticky top-0 bg-muted text-left">
              <tr>
                <th class="px-2 py-1.5 font-medium">{{ t("sqlServerPerformance.colQuery") }}</th>
                <th class="w-[80px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colExecutions") }}</th>
                <th class="w-[100px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colTotalCpu") }}</th>
                <th class="w-[100px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colAvgCpu") }}</th>
                <th class="w-[100px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colAvgDuration") }}</th>
                <th class="w-[90px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colAvgReads") }}</th>
                <th class="w-[150px] px-2 py-1.5 font-medium">{{ t("sqlServerPerformance.colLastExecution") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(query, index) in queries" :key="index" class="border-t align-top">
                <td class="px-2 py-1">
                  <span class="line-clamp-2 break-words font-mono text-[11px]" :title="query.text">{{ query.text }}</span>
                </td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ query.executions }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ query.totalCpuMs }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ query.avgCpuMs }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ query.avgDurationMs }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ query.avgLogicalReads }}</td>
                <td class="px-2 py-1 font-mono text-[11px] text-muted-foreground">{{ query.lastExecution }}</td>
              </tr>
            </tbody>
          </table>

          <table v-else class="w-full table-fixed border-collapse text-xs">
            <thead class="sticky top-0 bg-muted text-left">
              <tr>
                <th class="px-2 py-1.5 font-medium">{{ t("sqlServerPerformance.colWaitType") }}</th>
                <th class="w-[110px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colWaitingTasks") }}</th>
                <th class="w-[110px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colWaitMs") }}</th>
                <th class="w-[110px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colMaxWaitMs") }}</th>
                <th class="w-[110px] px-2 py-1.5 text-right font-medium">{{ t("sqlServerPerformance.colAvgWaitMs") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="wait in waits" :key="wait.waitType" class="border-t">
                <td class="truncate px-2 py-1 font-mono text-[11px]">{{ wait.waitType }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ wait.waitingTasks }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ wait.waitMs }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ wait.maxWaitMs }}</td>
                <td class="px-2 py-1 text-right font-mono text-[11px]">{{ wait.avgWaitMs }}</td>
              </tr>
            </tbody>
          </table>

          <p v-if="!loading && !error && ((tab === 'io' && !fileIo.length) || (tab === 'queries' && !queries.length) || (tab === 'waits' && !waits.length))" class="px-3 py-3 text-xs text-muted-foreground">
            {{ t("sqlServerPerformance.empty") }}
          </p>
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
