<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { translateBackendError } from "@/i18n/backend-errors";
import { executeQuery } from "@/lib/backend/api";
import {
  IncompleteQueryStoreResult,
  isSqlServerQueryStoreUnavailableError,
  parseSqlServerQueryStorePlanTimeline,
  parseSqlServerQueryStoreRegressions,
  parseSqlServerQueryStoreStatus,
  parseSqlServerQueryStoreTopQueries,
  sqlServerQueryStorePlanTimelineSql,
  sqlServerQueryStoreRegressionsSql,
  sqlServerQueryStoreStatusSql,
  sqlServerQueryStoreTopQueriesSql,
  SQLSERVER_QUERY_STORE_LOOKBACK_HOURS,
  type QueryStoreReport,
  type SqlServerQueryStorePlanInterval,
  type SqlServerQueryStoreRegression,
  type SqlServerQueryStoreStatus,
  type SqlServerQueryStoreTopQuery,
} from "@/lib/database/sqlServerQueryStore";

const { t, locale } = useI18n();
const open = defineModel<boolean>("open", { default: false });
const props = defineProps<{ connectionId: string; database: string }>();
const report = ref<QueryStoreReport>("cpu");
const lookback = ref(24);
const status = ref<SqlServerQueryStoreStatus | null>(null);
const queries = ref<(SqlServerQueryStoreTopQuery | SqlServerQueryStoreRegression)[]>([]);
const loading = ref(false);
const error = ref("");
const selectedId = ref<string | null>(null);
const timeline = ref<SqlServerQueryStorePlanInterval[]>([]);
const timelineLoading = ref(false);
const timelineError = ref("");
let reportRequest = 0;
let timelineRequest = 0;

const duration = computed(() => new Intl.NumberFormat(locale.value, { maximumSignificantDigits: 5 }));

function errorMessage(cause: unknown): string {
  if (cause instanceof IncompleteQueryStoreResult) return t("sqlServerQueryStore.incomplete");
  const message = translateBackendError(t, cause);
  return isSqlServerQueryStoreUnavailableError(message) ? t("sqlServerQueryStore.unavailable") : t("sqlServerQueryStore.failed", { message });
}

watch([open, () => props.connectionId, () => props.database, lookback, report], load, { immediate: true });
onScopeDispose(() => {
  reportRequest++;
  timelineRequest++;
});

async function load() {
  const request = ++reportRequest;
  timelineRequest++;
  selectedId.value = null;
  timeline.value = [];
  timelineLoading.value = false;
  timelineError.value = "";
  status.value = null;
  queries.value = [];
  error.value = "";
  const { connectionId, database } = props;
  const hours = lookback.value;
  const cpu = report.value === "cpu";
  loading.value = !!(open.value && connectionId && database);
  if (!loading.value) return;
  try {
    const options = await executeQuery(connectionId, database, sqlServerQueryStoreStatusSql(), undefined, undefined, { maxRows: 2, pageSize: 2 });
    if (request !== reportRequest) return;
    const snapshot = parseSqlServerQueryStoreStatus(options);
    status.value = snapshot;
    const sql = cpu ? sqlServerQueryStoreTopQueriesSql(hours, snapshot.asOfUtc) : sqlServerQueryStoreRegressionsSql(hours, snapshot.asOfUtc);
    const result = await executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 51, pageSize: 51 });
    if (request === reportRequest) queries.value = cpu ? parseSqlServerQueryStoreTopQueries(result) : parseSqlServerQueryStoreRegressions(result);
  } catch (cause) {
    if (request === reportRequest) error.value = errorMessage(cause);
  } finally {
    if (request === reportRequest) loading.value = false;
  }
}

async function selectQuery(id: string) {
  if (!status.value) return;
  const request = ++timelineRequest;
  selectedId.value = id;
  timeline.value = [];
  timelineError.value = "";
  timelineLoading.value = true;
  try {
    const sql = sqlServerQueryStorePlanTimelineSql(id, lookback.value, report.value, status.value.asOfUtc);
    const result = await executeQuery(props.connectionId, props.database, sql, undefined, undefined, { maxRows: 10000, pageSize: 10000 });
    if (request === timelineRequest) timeline.value = parseSqlServerQueryStorePlanTimeline(result);
  } catch (cause) {
    if (request === timelineRequest) timelineError.value = errorMessage(cause);
  } finally {
    if (request === timelineRequest) timelineLoading.value = false;
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[88vh] grid-rows-[auto_minmax(0,1fr)_auto] border border-border !bg-background-solid text-foreground shadow-2xl !backdrop-blur-none sm:max-w-[1000px]">
      <DialogHeader>
        <DialogTitle>{{ t("sqlServerQueryStore.title", { database: props.database }) }}</DialogTitle>
      </DialogHeader>

      <div class="grid min-h-0 content-start gap-3 overflow-y-auto">
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <Button v-for="view in ['cpu', 'regressions'] as const" :key="view" size="sm" :variant="report === view ? 'default' : 'outline'" :aria-pressed="report === view" @click="report = view">
            {{ t(`sqlServerQueryStore.${view}`) }}
          </Button>
          <Select v-model="lookback">
            <SelectTrigger class="h-8 w-[150px]" :aria-label="t('sqlServerQueryStore.period')"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem v-for="hours in SQLSERVER_QUERY_STORE_LOOKBACK_HOURS" :key="hours" :value="hours">{{ t(`sqlServerQueryStore.hours${hours}`) }}</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="ghost" size="sm" class="gap-1.5" :disabled="loading" @click="load"> <RefreshCw class="h-3.5 w-3.5" />{{ t("common.refresh") }} </Button>
          <span v-if="status" class="ml-auto text-muted-foreground"> {{ status.state }} · {{ status.captureMode }} · {{ t("sqlServerQueryStore.storage", { current: status.currentStorageMb ?? "-", max: status.maxStorageMb ?? "-" }) }} </span>
        </div>

        <p class="text-xs text-muted-foreground">{{ t(report === "cpu" ? "sqlServerQueryStore.cpuWindow" : "sqlServerQueryStore.comparisonWindow", { hours: lookback }) }}</p>
        <p v-if="error" role="alert" class="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">{{ error }}</p>
        <p v-else-if="loading" role="status" class="flex items-center gap-2 py-2 text-sm text-muted-foreground"><Loader2 class="size-4 animate-spin" />{{ t("sqlServerQueryStore.loading") }}</p>
        <template v-else-if="status">
          <div v-if="queries.length" class="max-h-[35vh] overflow-auto rounded-md border">
            <table class="w-full border-collapse text-right text-xs tabular-nums [&_td]:px-2 [&_td]:py-1 [&_th]:px-2 [&_th]:py-1.5 [&_th]:font-medium">
              <thead class="sticky top-0 bg-muted">
                <tr>
                  <th class="text-left">{{ t("sqlServerQueryStore.colId") }}</th>
                  <th class="w-full min-w-40 text-left">{{ t("sqlServerQueryStore.colQuery") }}</th>
                  <template v-if="report === 'cpu'">
                    <th>{{ t("sqlServerQueryStore.colExecutions") }}</th>
                    <th>{{ t("sqlServerQueryStore.colAvgCpu") }}</th>
                    <th>{{ t("sqlServerQueryStore.colMaxDuration") }}</th>
                    <th>{{ t("sqlServerQueryStore.colPlans") }}</th>
                    <th class="text-left">{{ t("sqlServerQueryStore.colLastSeen") }}</th>
                  </template>
                  <template v-else>
                    <th>{{ t("sqlServerQueryStore.increase") }}</th>
                    <th>{{ t("sqlServerQueryStore.recentAvg") }}</th>
                    <th>{{ t("sqlServerQueryStore.priorAvg") }}</th>
                    <th>{{ t("sqlServerQueryStore.recentCount") }}</th>
                    <th>{{ t("sqlServerQueryStore.priorCount") }}</th>
                  </template>
                </tr>
              </thead>
              <tbody>
                <tr v-for="query in queries" :key="query.queryId" class="border-t align-top" :class="{ 'bg-muted/50': selectedId === query.queryId }">
                  <td class="text-left">
                    <button type="button" class="font-mono text-primary underline" :aria-label="t('sqlServerQueryStore.timelineTitle', { id: query.queryId })" :aria-pressed="selectedId === query.queryId" @click="selectQuery(query.queryId)">{{ query.queryId }}</button>
                  </td>
                  <td class="text-left">
                    <span class="line-clamp-2 break-all font-mono text-[11px]" :title="query.text">{{ query.text }}</span>
                  </td>
                  <template v-if="'avgCpuMs' in query">
                    <td>{{ query.executions }}</td>
                    <td>{{ query.avgCpuMs }}</td>
                    <td>{{ query.maxDurationMs }}</td>
                    <td :class="{ 'font-semibold': query.planCount > 1 }">{{ query.planCount }}</td>
                    <td class="whitespace-nowrap text-left">{{ query.lastSeen }}</td>
                  </template>
                  <template v-else>
                    <td>+{{ duration.format(query.increaseMs) }}</td>
                    <td>{{ duration.format(query.recentAvgMs) }}</td>
                    <td>{{ duration.format(query.priorAvgMs) }}</td>
                    <td>{{ query.recentExecutions }}</td>
                    <td>{{ query.priorExecutions }}</td>
                  </template>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="py-2 text-xs text-muted-foreground">{{ t(report === "cpu" ? "sqlServerQueryStore.empty" : "sqlServerQueryStore.noRegressions") }}</p>
          <p v-if="queries.length && selectedId === null" class="text-xs text-muted-foreground">{{ t("sqlServerQueryStore.selectQuery") }}</p>
        </template>

        <section v-if="selectedId !== null" class="grid gap-2">
          <h3 class="font-medium">{{ t("sqlServerQueryStore.timelineTitle", { id: selectedId }) }}</h3>
          <p class="text-xs text-muted-foreground">{{ t(report === "cpu" ? "sqlServerQueryStore.cpuTimeline" : "sqlServerQueryStore.regressionTimeline") }}</p>
          <p v-if="timelineError" role="alert" class="text-sm text-destructive">{{ timelineError }}</p>
          <p v-else-if="timelineLoading" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerQueryStore.loading") }}</p>
          <p v-else-if="!timeline.length" class="text-xs text-muted-foreground">{{ t("sqlServerQueryStore.noIntervals") }}</p>
          <div v-else class="max-h-[25vh] overflow-auto rounded-md border">
            <table class="w-full whitespace-nowrap text-left text-xs tabular-nums [&_td]:px-2 [&_td]:py-1 [&_th]:px-2 [&_th]:py-1.5 [&_th]:font-medium">
              <thead class="sticky top-0 bg-muted">
                <tr>
                  <th>{{ t("sqlServerQueryStore.intervalStart") }}</th>
                  <th>{{ t("sqlServerQueryStore.intervalEnd") }}</th>
                  <th v-if="report === 'regressions'">{{ t("sqlServerQueryStore.period") }}</th>
                  <th>{{ t("sqlServerQueryStore.planId") }}</th>
                  <th class="text-right">{{ t("sqlServerQueryStore.colExecutions") }}</th>
                  <th class="text-right">{{ t("sqlServerQueryStore.avgDuration") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="entry in timeline" :key="`${entry.intervalId}:${entry.planId}`" class="border-t">
                  <td>{{ entry.startUtc }}</td>
                  <td>{{ entry.endUtc }}</td>
                  <td v-if="report === 'regressions'">{{ t(entry.recent ? "sqlServerQueryStore.recent" : "sqlServerQueryStore.prior") }}</td>
                  <td class="font-mono">{{ entry.planId }}</td>
                  <td class="text-right">{{ entry.executions }}</td>
                  <td class="text-right">{{ duration.format(entry.avgDurationMs) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
      <DialogFooter
        ><Button variant="outline" @click="open = false">{{ t("common.close") }}</Button></DialogFooter
      >
    </DialogContent>
  </Dialog>
</template>
