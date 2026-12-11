<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { FolderOpen, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { compareSqlPlanOperators, preferredSqlPlanStatement } from "@/lib/diagram/sqlPlanComparison";
import { readSqlPlanFile, SqlPlanFileError, type SqlPlanFile } from "@/lib/diagram/sqlPlanFile";
import ExplainPlanViewer from "./ExplainPlanViewer.vue";

const open = defineModel<boolean>("open");
const { t } = useI18n();
const id = useId();
const sides = ["baseline", "candidate"] as const;
type Side = (typeof sides)[number];
type View = Side | "comparison";
type Notice = { kind: "reading" | "cancelled" } | { kind: "error"; code: SqlPlanFileError["code"] | "empty" };

const files = shallowRef<Partial<Record<Side, SqlPlanFile>>>({});
const selected = reactive<Record<Side, number>>({ baseline: -1, candidate: -1 });
const notices = reactive<Record<Side, Notice | null>>({ baseline: null, candidate: null });
const readId: Record<Side, number> = { baseline: 0, candidate: 0 };
const view = ref<View>("baseline");
const showUnchanged = ref(false);
const baseline = computed(() => files.value.baseline?.statements[selected.baseline]);
const candidate = computed(() => files.value.candidate?.statements[selected.candidate]);
const inspectedFile = computed(() => files.value[view.value === "candidate" ? "candidate" : "baseline"]);
const inspectedStatement = computed(() => (view.value === "candidate" ? candidate.value : baseline.value));

const differences = computed(() => (baseline.value && candidate.value ? compareSqlPlanOperators(baseline.value.nodes, candidate.value.nodes) : []));
const changes = computed(() => differences.value.filter((row) => row.status !== "unchanged"));
const filtered = computed(() => (showUnchanged.value ? differences.value : changes.value));
// Bound the initial DOM even when every operator differs in a large plan.
const batchSize = 100;
const limit = ref(batchSize);
const visibleRows = computed(() => filtered.value.slice(0, limit.value));
watch([baseline, candidate, showUnchanged], () => {
  limit.value = batchSize;
});

const metrics = [
  { field: "rows", label: "explain.estRows" },
  { field: "cost", label: "explain.cost" },
  { field: "width", label: "sqlPlanFile.rowSize" },
] as const;
const badgeClass = {
  added: "bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200",
  removed: "bg-destructive/10 text-destructive",
  changed: "bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200",
  unchanged: "bg-muted text-muted-foreground",
};

function pairStatements() {
  selected.candidate = baseline.value && files.value.candidate ? preferredSqlPlanStatement(baseline.value, files.value.candidate.statements) : -1;
  view.value = selected.candidate < 0 ? "baseline" : "comparison";
}

function selectStatement(side: Side, event: Event) {
  selected[side] = Number((event.currentTarget as HTMLSelectElement).value);
  if (side === "baseline") pairStatements();
  else view.value = candidate.value ? "comparison" : "baseline";
}

function statementLabel(statement: SqlPlanFile["statements"][number], index: number) {
  const label = t("sqlPlanFile.statementNumber", { number: index + 1 });
  const text = statement.text.trim() || statement.queryHash;
  const preview = text.slice(0, 160).replace(/\s+/g, " ");
  return preview ? `${label} · ${preview}${text.length > 160 ? "…" : ""}` : label;
}

function cancelPicker(side: Side) {
  ++readId[side];
  notices[side] = { kind: "cancelled" };
}

async function chooseFile(side: Side, event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ""; // Allow retrying the same file; the accepted name is displayed separately.
  if (!open.value || (side === "candidate" && !files.value.baseline)) return;
  if (!file) return cancelPicker(side);

  const request = ++readId[side];
  if (file.size === 0) {
    notices[side] = { kind: "error", code: "empty" };
    return;
  }
  notices[side] = { kind: "reading" };
  try {
    const result = await readSqlPlanFile(file);
    if (request !== readId[side] || !open.value) return;
    if (!result.statements.length) {
      notices[side] = { kind: "error", code: "invalid" };
      return;
    }
    files.value = { ...files.value, [side]: result };
    notices[side] = null;
    if (side === "baseline") selected.baseline = 0;
    pairStatements();
  } catch (error) {
    if (request === readId[side] && open.value) notices[side] = { kind: "error", code: error instanceof SqlPlanFileError ? error.code : "read" };
  }
}

function focusPicker(side: Side) {
  document.getElementById(`${id}-${side}-file`)?.focus();
}

function clearCandidate() {
  ++readId.candidate;
  files.value = { baseline: files.value.baseline };
  notices.candidate = null;
  selected.candidate = -1;
  view.value = "baseline";
  void nextTick(() => focusPicker("candidate"));
}

function reset() {
  for (const side of sides) {
    ++readId[side];
    selected[side] = -1;
    notices[side] = null;
  }
  files.value = {};
  showUnchanged.value = false;
  view.value = "baseline";
}
watch(
  open,
  (isOpen) => {
    if (!isOpen) reset();
  },
  { flush: "sync" },
);
onBeforeUnmount(reset);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent :show-close-button="false" :aria-describedby="`${id}-description`" class="flex min-h-0 flex-col gap-0 p-0" :class="files.baseline ? 'h-[88vh] max-w-6xl' : 'max-w-2xl'" @open-auto-focus.prevent="focusPicker('baseline')">
      <DialogHeader class="relative shrink-0 gap-1 border-b py-3 pl-4 pr-12">
        <DialogTitle>{{ t("sqlPlanFile.title") }}</DialogTitle>
        <DialogDescription :id="`${id}-description`">{{ t("sqlPlanFile.description") }}</DialogDescription>
        <DialogClose as-child>
          <Button type="button" variant="ghost" size="icon-sm" class="absolute right-2 top-2" :aria-label="t('common.close')">
            <X aria-hidden="true" />
          </Button>
        </DialogClose>
      </DialogHeader>

      <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div class="grid shrink-0 gap-3 bg-muted/20 p-3 sm:grid-cols-2">
          <section v-for="side in sides" :key="side" :aria-labelledby="`${id}-${side}-heading`" class="min-w-0 space-y-2 rounded-md border bg-background p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 :id="`${id}-${side}-heading`" class="text-sm font-semibold">{{ t(`sqlPlanFile.${side}.label`) }}</h3>
              <div class="flex flex-wrap items-center gap-1">
                <input
                  :id="`${id}-${side}-file`"
                  type="file"
                  accept=".sqlplan"
                  class="peer sr-only"
                  :disabled="side === 'candidate' && !files.baseline"
                  :aria-describedby="`${id}-${side}-state`"
                  :aria-invalid="notices[side]?.kind === 'error' || undefined"
                  @change="chooseFile(side, $event)"
                  @cancel="cancelPicker(side)"
                />
                <Button as="label" :for="`${id}-${side}-file`" variant="outline" size="sm" class="cursor-pointer peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-disabled:cursor-not-allowed peer-disabled:opacity-50">
                  <FolderOpen aria-hidden="true" />
                  {{ t(`sqlPlanFile.${side}.${files[side] ? "replace" : "choose"}`) }}
                </Button>
                <Button v-if="side === 'candidate' && (files.candidate || notices.candidate?.kind === 'reading')" type="button" variant="ghost" size="sm" @click="clearCandidate">
                  {{ t("sqlPlanFile.clearCandidate") }}
                </Button>
              </div>
            </div>
            <div :id="`${id}-${side}-state`" class="space-y-1 text-xs">
              <p role="status" class="break-all text-muted-foreground">
                <bdi v-if="files[side]" class="font-mono text-foreground">{{ files[side]?.name }}</bdi>
                <template v-else>{{ t(`sqlPlanFile.${side}.hint`) }}</template>
                <span v-if="notices[side]?.kind === 'reading'" class="block">{{ t("sqlPlanFile.reading") }}</span>
                <span v-else-if="notices[side]?.kind === 'cancelled'" class="block">{{ t("sqlPlanFile.cancelled") }}</span>
              </p>
              <p v-if="notices[side]?.kind === 'error'" role="alert" class="text-destructive">{{ t(`sqlPlanFile.errors.${notices[side].code}`) }}</p>
            </div>
            <div v-if="files[side]" class="space-y-1">
              <label :for="`${id}-${side}-statement`" class="block text-xs font-medium">{{ t(`sqlPlanFile.${side}.statement`) }}</label>
              <select
                :id="`${id}-${side}-statement`"
                class="h-8 w-full min-w-0 rounded-md border bg-background px-2 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                :value="selected[side]"
                :aria-describedby="side === 'candidate' && selected.candidate === -1 ? `${id}-pairing` : undefined"
                @change="selectStatement(side, $event)"
              >
                <option v-if="side === 'candidate'" :value="-1" disabled>{{ t("sqlPlanFile.chooseStatement") }}</option>
                <option v-for="(statement, index) in files[side]?.statements" :key="index" :value="index">{{ statementLabel(statement, index) }}</option>
              </select>
              <p v-if="side === 'candidate' && selected.candidate === -1" :id="`${id}-pairing`" role="status" class="text-xs text-muted-foreground">{{ t("sqlPlanFile.manualPairing") }}</p>
            </div>
          </section>
        </div>

        <div v-if="files.baseline" class="flex min-h-72 flex-1 flex-col border-t">
          <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
            <div role="group" :aria-label="t('sqlPlanFile.view')" class="flex flex-wrap gap-1 rounded-md bg-muted/60 p-0.5">
              <Button v-for="side in sides" :key="side" type="button" size="sm" :variant="view === side ? 'secondary' : 'ghost'" :aria-pressed="view === side" :aria-controls="`${id}-workspace`" :disabled="side === 'candidate' && !candidate" @click="view = side">
                {{ t(`sqlPlanFile.${side}.view`) }}
              </Button>
              <Button type="button" size="sm" :variant="view === 'comparison' ? 'secondary' : 'ghost'" :aria-pressed="view === 'comparison'" :aria-controls="`${id}-workspace`" :disabled="!candidate" @click="view = 'comparison'">
                {{ t("sqlPlanFile.comparison") }}
              </Button>
            </div>
            <label v-if="view === 'comparison'" class="inline-flex cursor-pointer items-center gap-2 text-xs">
              <input v-model="showUnchanged" type="checkbox" class="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-ring" />
              {{ t("sqlPlanFile.showUnchanged") }}
            </label>
          </div>

          <div v-if="view === 'comparison'" :id="`${id}-workspace`" role="region" :aria-label="t('sqlPlanFile.comparison')" tabindex="0" class="min-h-0 flex-1 overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
            <table class="w-full min-w-[34rem] table-fixed border-separate border-spacing-0 text-left text-xs">
              <caption class="px-3 py-2 text-left text-muted-foreground">
                <span class="font-medium text-foreground">{{ t("sqlPlanFile.summary", { changed: changes.length, total: differences.length }) }}</span>
                {{
                  t("sqlPlanFile.pathHint")
                }}
              </caption>
              <colgroup>
                <col class="w-24" />
                <col />
                <col />
              </colgroup>
              <thead class="sticky top-0 bg-muted">
                <tr>
                  <th scope="col" class="border-y px-3 py-2 font-medium">{{ t("sqlPlanFile.path") }}</th>
                  <th v-for="side in sides" :key="side" scope="col" class="border-y border-l px-3 py-2 font-medium">{{ t(`sqlPlanFile.${side}.label`) }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!filtered.length">
                  <td colspan="3" class="p-6 text-center text-muted-foreground">{{ t("sqlPlanFile.noChanges") }}</td>
                </tr>
                <tr v-for="row in visibleRows" :key="row.path" class="align-top">
                  <th scope="row" class="space-y-1 border-b px-3 py-2 font-normal">
                    <span class="block break-all font-mono">{{ row.path }}</span>
                    <span class="inline-block rounded px-1.5 py-0.5 font-medium" :class="badgeClass[row.status]">{{ t(`sqlPlanFile.status.${row.status}`) }}</span>
                  </th>
                  <td v-for="(node, column) in [row.before, row.after]" :key="column" class="space-y-1 border-b border-l px-3 py-2 [overflow-wrap:anywhere]">
                    <template v-if="node">
                      <strong class="font-semibold">{{ node.nodeType }}</strong>
                      <div v-if="node.relation || node.index" class="space-x-1 font-mono text-muted-foreground">
                        <span v-if="node.relation"
                          ><span class="sr-only">{{ t("explain.relation") }}: </span>{{ node.relation }}</span
                        >
                        <span v-if="node.index"
                          ><span class="sr-only">{{ t("explain.index") }}: </span>[{{ node.index }}]</span
                        >
                      </div>
                      <dl class="flex flex-wrap gap-x-3 gap-y-0.5">
                        <template v-for="metric in metrics" :key="metric.field">
                          <div v-if="node[metric.field] != null" class="flex gap-1">
                            <dt class="text-muted-foreground">{{ t(metric.label) }}</dt>
                            <dd class="font-mono tabular-nums">{{ node[metric.field] }}</dd>
                          </div>
                        </template>
                      </dl>
                      <ul v-if="node.details.length" :aria-label="t('explain.details')" class="space-y-0.5 border-l-2 pl-2 text-muted-foreground">
                        <li v-for="(detail, index) in node.details" :key="index" class="whitespace-pre-wrap">{{ detail }}</li>
                      </ul>
                    </template>
                    <span v-else class="text-muted-foreground">{{ t("sqlPlanFile.notPresent") }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
            <Button v-if="visibleRows.length < filtered.length" type="button" variant="outline" size="sm" class="m-3" @click="limit += batchSize">{{ t("sqlPlanFile.showMore") }}</Button>
          </div>
          <section v-else-if="inspectedFile && inspectedStatement" :id="`${id}-workspace`" :aria-label="t(`sqlPlanFile.${view}.view`)" class="min-h-0 min-w-0 flex-1 overflow-hidden">
            <ExplainPlanViewer :plan="{ databaseType: 'sqlserver', raw: inspectedFile.xml, nodes: inspectedStatement.nodes }" :sql-plan-bytes="inspectedFile.bytes" :sql-plan-file-name="inspectedFile.name" default-view="tree" />
          </section>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
