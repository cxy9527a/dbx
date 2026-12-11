<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { getSqlServerAgentCatalog } from "@/lib/backend/api";
import type { AgentCatalog, AgentCatalogResult } from "@/lib/sqlserver/sqlServerAgent";

const props = defineProps<{ connectionId: string }>();
const { t } = useI18n();
const columns = {
  alerts: ["name", "enabled", "category", "severity", "messageId"],
  operators: ["name", "enabled", "id"],
  proxies: ["name", "enabled", "description", "id"],
  subsystems: ["name", "description", "workers", "id"],
} satisfies Record<AgentCatalog, string[]>;
const selected = ref<AgentCatalog | "">("");
const revision = ref(0);
const result = ref<AgentCatalogResult>();
watch(
  [selected, () => props.connectionId, revision],
  async ([kind, connectionId], _, onCleanup) => {
    let active = true;
    onCleanup(() => {
      active = false;
    });
    result.value = undefined;
    if (!kind) return;
    try {
      const response = await getSqlServerAgentCatalog(connectionId, kind);
      if (active) result.value = response;
    } catch {
      if (active) result.value = { status: "error", rows: [] };
    }
  },
  { flush: "sync" },
);
</script>

<template>
  <section class="flex min-h-0 flex-col gap-3 p-4 text-xs">
    <div class="flex flex-wrap items-center gap-2">
      <label class="flex items-center gap-2 font-medium">
        {{ t("sqlServerAgent.catalog.title") }}
        <select v-model="selected" class="rounded border bg-background px-2 py-1">
          <option disabled value="">{{ t("sqlServerAgent.catalog.select") }}</option>
          <option v-for="(_, kind) in columns" :key="kind" :value="kind">{{ t(`sqlServerAgent.catalog.${kind}`) }}</option>
        </select>
      </label>
      <Button v-if="selected" size="sm" variant="outline" :disabled="!result" @click="revision++">{{ t("sqlServerAgent.refresh") }}</Button>
    </div>
    <p v-if="selected && !result" role="status">{{ t("sqlServerAgent.loading") }}</p>
    <p v-else-if="result && result.status !== 'available'" role="status">{{ t(`sqlServerAgent.catalog.${result.status}`) }}</p>
    <p v-else-if="result && !result.rows.length" role="status">{{ t("sqlServerAgent.catalog.empty") }}</p>
    <div v-if="selected && result?.rows.length" class="overflow-auto">
      <table class="w-full text-start">
        <thead>
          <tr>
            <th v-for="key in columns[selected]" :key="key" class="border-b p-2 text-start">{{ t(`sqlServerAgent.catalog.${key}`) }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, index) in result.rows" :key="index">
            <td v-for="(key, i) in columns[selected]" :key="key" class="border-b p-2">{{ key === "enabled" && row[i] != null ? t(row[i] === "1" ? "sqlServerAgent.enabled" : "sqlServerAgent.disabled") : (row[i] ?? "—") }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
