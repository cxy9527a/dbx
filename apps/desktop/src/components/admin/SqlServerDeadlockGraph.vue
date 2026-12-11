<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowRight } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { translateBackendError } from "@/i18n/backend-errors";
import { executeQuery } from "@/lib/backend/api";
import { readSqlServerDeadlocks, sqlServerDeadlockGraph, sqlServerDeadlocksSql, type SqlServerDeadlockEvent } from "@/lib/database/sqlServerDeadlocks";

const props = defineProps<{ connectionId: string }>();
const { t } = useI18n();
const events = ref<SqlServerDeadlockEvent[]>([]);
const selected = ref(0);
const loading = ref(false);
const failure = ref<unknown>();
const error = computed(() => (failure.value == null ? "" : translateBackendError(t, failure.value)));
const available = ref(false);
const truncated = ref(false);
const event = computed(() => events.value[selected.value]);
const edges = computed(() => event.value && sqlServerDeadlockGraph(event.value.xml));
let revision = 0;

async function load() {
  const current = ++revision;
  events.value = [];
  selected.value = 0;
  failure.value = undefined;
  truncated.value = false;
  available.value = false;
  loading.value = true;
  try {
    const result = await executeQuery(props.connectionId, "master", sqlServerDeadlocksSql, undefined, undefined, { maxRows: 21, pageSize: 21, executionMode: "simple" });
    if (current !== revision) return;
    const snapshot = readSqlServerDeadlocks(result);
    available.value = snapshot.available;
    truncated.value = snapshot.ringTruncated;
    events.value = snapshot.events;
  } catch (cause) {
    if (current === revision) failure.value = cause;
  } finally {
    if (current === revision) loading.value = false;
  }
}

defineExpose({ refresh: load, loading });
watch(() => props.connectionId, load, { immediate: true });
onBeforeUnmount(() => ++revision);
</script>

<template>
  <section class="space-y-2 p-3 text-xs" :aria-label="t('sqlServerPerformance.deadlocks')">
    <p class="text-muted-foreground">{{ t("sqlServerPerformance.deadlockSource") }}</p>
    <p v-if="loading" role="status">{{ t("sqlServerPerformance.loading") }}</p>
    <p v-else-if="error" role="alert">{{ t("sqlServerPerformance.failed", { message: error }) }}</p>
    <p v-else-if="!available" role="status">{{ t("sqlServerPerformance.deadlockUnavailable") }}</p>
    <template v-else>
      <p v-if="truncated" role="status" class="text-amber-700">{{ t("sqlServerPerformance.deadlockTruncated") }}</p>
      <p v-if="!events.length" role="status">{{ t("sqlServerPerformance.deadlockEmpty") }}</p>
      <template v-else-if="event">
        <div class="flex flex-wrap gap-1" :aria-label="t('sqlServerPerformance.deadlocks')">
          <Button v-for="(item, i) in events" :key="i" size="sm" :variant="selected === i ? 'secondary' : 'ghost'" :aria-pressed="selected === i" @click="selected = i">{{ item.timestamp }}</Button>
        </div>
        <table v-if="edges" class="w-full table-fixed border-collapse text-left" :aria-label="t('sqlServerPerformance.deadlockGraph')">
          <thead>
            <tr class="border-b">
              <th class="p-2">{{ t("sqlServerPerformance.waiter") }}</th>
              <th class="p-2">{{ t("sqlServerPerformance.resource") }}</th>
              <th class="p-2">{{ t("sqlServerPerformance.holder") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(edge, i) in edges" :key="i" class="border-b align-top">
              <td class="break-words p-2">
                <span :title="edge.waiting.id">SPID {{ edge.waiting.spid }}</span> <span v-if="edge.waiting.victim" class="font-semibold">{{ t("sqlServerPerformance.victim") }}</span
                ><span v-if="edge.requested"> · {{ edge.requested }}</span>
              </td>
              <td class="break-all p-2">
                <div class="flex items-center gap-1">
                  <ArrowRight aria-hidden="true" class="h-3 w-3 shrink-0" /><span
                    >{{ edge.resource }}<template v-if="edge.index"> · {{ edge.index }}</template
                    ><template v-if="edge.resourceId"> · {{ edge.resourceId }}</template></span
                  ><ArrowRight aria-hidden="true" class="h-3 w-3 shrink-0" />
                </div>
              </td>
              <td class="break-words p-2">
                <span :title="edge.holding.id">SPID {{ edge.holding.spid }}</span> <span v-if="edge.holding.victim" class="font-semibold">{{ t("sqlServerPerformance.victim") }}</span
                ><span v-if="edge.held"> · {{ edge.held }}</span>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else role="status">{{ t("sqlServerPerformance.deadlockGraphUnavailable") }}</p>
        <details :key="selected">
          <summary class="cursor-pointer">{{ t("sqlServerPerformance.deadlockXml") }}</summary>
          <pre class="max-h-72 select-text overflow-auto p-2 font-mono">{{ event.xml }}</pre>
        </details>
      </template>
    </template>
  </section>
</template>
