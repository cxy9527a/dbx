<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { uuid } from "@/lib/common/utils";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import {
  buildSqlServerDatabaseFileGrowthChange,
  buildSqlServerDatabaseOptionChanges,
  isSqlServerCompatibilityLevel,
  parseSqlServerDatabaseFiles,
  parseSqlServerDatabaseOptions,
  readSqlServerIntegrityResult,
  sqlServerIntegrityCheckSql,
  type SqlServerIntegrityResult,
  SQLSERVER_PAGE_VERIFY_OPTIONS,
  SQLSERVER_RECOVERY_MODELS,
  sqlServerDatabaseFilesSql,
  sqlServerDatabaseOptionsSql,
  type SqlServerDatabaseFile,
  type SqlServerDatabaseOptions,
} from "@/lib/database/sqlServerDatabaseProperties";
import { useConnectionStore } from "@/stores/connectionStore";

const { t } = useI18n();
const connectionStore = useConnectionStore();

const open = defineModel<boolean>("open", { default: false });
const props = defineProps<{ connectionId: string; database: string }>();

interface GrowthDraft {
  mode: "MB" | "PERCENT";
  value: string;
}

const loading = ref(false);
const saving = ref(false);
const loadError = ref("");
const saveError = ref("");
const refreshRequired = ref(false);
const current = ref<SqlServerDatabaseOptions | null>(null);
const files = ref<SqlServerDatabaseFile[]>([]);
const draft = ref({ recoveryModel: "FULL", compatibilityLevel: 150, autoClose: false, autoShrink: false, pageVerify: "CHECKSUM" });
const growth = ref<Record<number, GrowthDraft>>({});
let loadToken = 0;

const id = useId();
const readOnly = computed(() => current.value?.readOnly === true || connectionIsEffectivelyReadOnly(connectionStore.getConfig(props.connectionId)));
const editorDisabled = computed(() => readOnly.value || saving.value || refreshRequired.value);
const pending = computed(() => {
  const invalidFiles = new Set<number>();
  if (!current.value || readOnly.value) return { statements: [], invalidFiles };
  const statements = buildSqlServerDatabaseOptionChanges(current.value, {
    recoveryModel: draft.value.recoveryModel,
    compatibilityLevel: Number(draft.value.compatibilityLevel),
    autoClose: draft.value.autoClose,
    autoShrink: draft.value.autoShrink,
    pageVerify: draft.value.pageVerify,
  });
  for (const file of files.value) {
    const input = growth.value[file.fileId];
    if (!input || file.isReadOnly) continue;
    const raw = String(input.value).trim();
    const value = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) ? Number(raw) : NaN;
    const percent = input.mode === "PERCENT";
    const statement = buildSqlServerDatabaseFileGrowthChange(current.value.name, file, percent ? { growthPercent: value } : { growthMb: value });
    if (statement) statements.push(statement);
    else if (value !== (percent ? file.growthPercent : file.growthMb)) invalidFiles.add(file.fileId);
  }
  return { statements, invalidFiles };
});
const invalidLevel = computed(() => !!current.value && Number(draft.value.compatibilityLevel) !== current.value.compatibilityLevel && !isSqlServerCompatibilityLevel(Number(draft.value.compatibilityLevel)));
const canSave = computed(() => open.value && !loading.value && !editorDisabled.value && !loadError.value && !invalidLevel.value && !pending.value.invalidFiles.size && pending.value.statements.length > 0);
const touchesRiskyOption = computed(() => pending.value.statements.some((sql) => /SET (RECOVERY|COMPATIBILITY_LEVEL)\b/.test(sql)));

const checkStatus = ref<SqlServerIntegrityResult["status"] | "idle" | "running" | "stopping" | "stopped">("idle");
const checkOutput = ref("");
const checking = computed(() => checkStatus.value === "running" || checkStatus.value === "stopping");
let activeCheck: { executionId: string; cancelled: boolean } | undefined;

watch(
  [open, () => props.connectionId, () => props.database],
  (_, __, onCleanup) => {
    checkStatus.value = "idle";
    checkOutput.value = "";
    onCleanup(() => {
      cancelCheck();
      activeCheck = undefined;
    });
    void load();
  },
  { immediate: true },
);

function cancelCheck() {
  const run = activeCheck;
  if (!run || run.cancelled) return;
  run.cancelled = true;
  checkStatus.value = "stopping";
  void api
    .cancelQuery(run.executionId)
    .then((requested) => {
      if (!requested && activeCheck === run) checkOutput.value = t("sqlServerIntegrity.cancelUnconfirmed");
    })
    .catch((error) => {
      if (activeCheck === run) checkOutput.value = translateBackendError(t, error);
    });
}

async function checkIntegrity() {
  const connectionId = props.connectionId;
  const database = current.value?.name;
  if (activeCheck || !open.value || !connectionId || !database || database !== props.database) return;
  const run = { executionId: uuid(), cancelled: false };
  const clientSessionId = `sqlserver-checkdb:${run.executionId}`;
  activeCheck = run;
  checkStatus.value = "running";
  checkOutput.value = "";
  let outcome: SqlServerIntegrityResult = { status: "incomplete", output: "" };
  try {
    const results = await api.executeMulti(connectionId, database, sqlServerIntegrityCheckSql(database), undefined, run.executionId, { clientSessionId, executionMode: "simple", timeoutSecs: 0, maxRows: 1000 });
    outcome = readSqlServerIntegrityResult(results, database, (error) => translateBackendError(t, error));
  } catch (error) {
    outcome.output = translateBackendError(t, error);
  } finally {
    try {
      await api.closeClientConnectionSession(connectionId, database, clientSessionId);
    } catch (error) {
      outcome.status = "incomplete";
      outcome.output = [outcome.output, translateBackendError(t, error)].filter(Boolean).join("\n");
    }
  }
  if (activeCheck !== run || !open.value || props.connectionId !== connectionId || props.database !== database) return;
  activeCheck = undefined;
  checkStatus.value = run.cancelled ? "stopped" : outcome.status;
  checkOutput.value = [checkOutput.value, outcome.output].filter(Boolean).join("\n");
}

async function load() {
  const token = ++loadToken;
  current.value = null;
  files.value = [];
  growth.value = {};
  loadError.value = "";
  saveError.value = "";
  refreshRequired.value = false;
  loading.value = !!(open.value && props.connectionId && props.database);
  if (!loading.value) return;
  try {
    const [optionsResult, filesResult] = await Promise.all([
      api.executeQuery(props.connectionId, props.database, sqlServerDatabaseOptionsSql(props.database), undefined, undefined, { maxRows: 1, pageSize: 1 }),
      api.executeQuery(props.connectionId, props.database, sqlServerDatabaseFilesSql(props.database), undefined, undefined, { maxRows: 32768, pageSize: 32768 }),
    ]);
    if (token !== loadToken) return;
    const options = parseSqlServerDatabaseOptions(optionsResult, props.database);
    const databaseFiles = parseSqlServerDatabaseFiles(filesResult, props.database);
    if (!options || !databaseFiles) {
      loadError.value = t("sqlServerFileGrowth.incompleteCatalog");
      return;
    }
    current.value = options;
    files.value = databaseFiles;
    draft.value = {
      recoveryModel: options.recoveryModel,
      compatibilityLevel: options.compatibilityLevel,
      autoClose: options.autoClose,
      autoShrink: options.autoShrink,
      pageVerify: options.pageVerify ?? "",
    };
    growth.value = Object.fromEntries(files.value.map((file) => [file.fileId, file.growthPercent !== null ? { mode: "PERCENT" as const, value: String(file.growthPercent) } : { mode: "MB" as const, value: file.growthMb === null ? "" : String(file.growthMb) }]));
  } catch (error: any) {
    if (token === loadToken) loadError.value = translateBackendError(t, error);
  } finally {
    if (token === loadToken) loading.value = false;
  }
}

async function save() {
  if (!canSave.value) return;
  const token = loadToken;
  saving.value = true;
  saveError.value = "";
  try {
    const result = await api.executeQuery(props.connectionId, props.database, pending.value.statements.join("\n"), undefined, undefined, { maxRows: 1, pageSize: 1 });
    if (result.execution_error) throw result.error ?? new Error(t("sqlServerFileGrowth.saveFailed"));
    if (token === loadToken) await load();
  } catch (error: unknown) {
    if (token === loadToken) {
      saveError.value = translateBackendError(t, error);
      refreshRequired.value = true;
    }
  } finally {
    saving.value = false;
  }
}

function setGrowthMode(file: SqlServerDatabaseFile, mode: "MB" | "PERCENT") {
  growth.value[file.fileId] = { mode, value: growth.value[file.fileId]?.value ?? "" };
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[86vh] border border-border !bg-background-solid text-foreground shadow-2xl !backdrop-blur-none sm:max-w-[760px]">
      <DialogHeader>
        <DialogTitle>{{ t("sqlServerDatabaseProperties.title", { database: props.database }) }}</DialogTitle>
      </DialogHeader>

      <div class="grid max-h-[calc(86vh-9rem)] gap-4 overflow-y-auto pr-1">
        <div v-if="loading" class="flex items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          {{ t("sqlServerDatabaseProperties.loading") }}
        </div>
        <p v-else-if="loadError" class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{{ loadError }}</p>

        <template v-else-if="current">
          <section class="grid gap-2 rounded-md border p-3">
            <div class="text-sm font-medium">{{ t("sqlServerDatabaseProperties.general") }}</div>
            <div class="grid grid-cols-[160px_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
              <span class="text-muted-foreground">{{ t("sqlServerDatabaseProperties.state") }}</span>
              <span class="font-mono text-xs">{{ current.stateDesc }}</span>
              <span class="text-muted-foreground">{{ t("sqlServerDatabaseProperties.collation") }}</span>
              <span class="truncate font-mono text-xs" :title="current.collation ?? ''">{{ current.collation ?? "-" }}</span>
            </div>
          </section>

          <section class="grid min-w-0 gap-2 rounded-md border p-3">
            <div class="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" :disabled="checking" @click="checkIntegrity">
                <Loader2 v-if="checking" aria-hidden="true" class="mr-1.5 h-4 w-4 animate-spin" />
                {{ t("sqlServerIntegrity.action") }}
              </Button>
              <Button v-if="checking" type="button" size="sm" variant="ghost" :disabled="checkStatus === 'stopping'" @click="cancelCheck">{{ t("common.cancel") }}</Button>
            </div>
            <p role="status" class="text-sm text-muted-foreground">{{ t(`sqlServerIntegrity.${checkStatus}`, { database: current.name }) }}</p>
            <pre v-if="checkOutput" tabindex="0" data-native-clipboard class="max-h-48 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-xs whitespace-pre-wrap break-words select-text">{{ checkOutput }}</pre>
          </section>

          <section class="grid gap-3 rounded-md border p-3">
            <div class="text-sm font-medium">{{ t("sqlServerDatabaseProperties.options") }}</div>
            <div class="grid gap-3 sm:grid-cols-2">
              <div class="grid gap-1">
                <Label>{{ t("sqlServerDatabaseProperties.recoveryModel") }}</Label>
                <Select v-model="draft.recoveryModel" :disabled="editorDisabled">
                  <SelectTrigger class="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="model in SQLSERVER_RECOVERY_MODELS" :key="model" :value="model">{{ model }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div class="grid gap-1">
                <Label>{{ t("sqlServerDatabaseProperties.compatibilityLevel") }}</Label>
                <Input v-model.number="draft.compatibilityLevel" type="number" class="h-9" :aria-invalid="invalidLevel || undefined" :aria-describedby="invalidLevel ? `${id}-compatibility-error` : undefined" :disabled="editorDisabled" />
                <p v-if="invalidLevel" :id="`${id}-compatibility-error`" class="text-xs text-destructive">{{ t("sqlServerFileGrowth.invalidLevel") }}</p>
              </div>
              <div class="grid gap-1">
                <Label>{{ t("sqlServerDatabaseProperties.pageVerify") }}</Label>
                <Select v-model="draft.pageVerify" :disabled="editorDisabled">
                  <SelectTrigger class="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="option in SQLSERVER_PAGE_VERIFY_OPTIONS" :key="option" :value="option">{{ option }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div class="flex items-end gap-6 pb-1">
                <label class="flex items-center gap-2 text-sm"><Switch v-model="draft.autoClose" :disabled="editorDisabled" />{{ t("sqlServerDatabaseProperties.autoClose") }}</label>
                <label class="flex items-center gap-2 text-sm"><Switch v-model="draft.autoShrink" :disabled="editorDisabled" />{{ t("sqlServerDatabaseProperties.autoShrink") }}</label>
              </div>
            </div>
          </section>

          <section class="grid gap-2 rounded-md border p-3">
            <div class="text-sm font-medium">{{ t("sqlServerDatabaseProperties.files") }}</div>
            <div class="overflow-x-auto">
              <div class="min-w-[640px] divide-y rounded-md border">
                <div class="grid grid-cols-[minmax(120px,1.2fr)_80px_minmax(150px,1.6fr)_90px_90px_150px] gap-2 bg-muted px-3 py-2 text-xs font-medium text-muted-foreground">
                  <div>{{ t("sqlServerDatabaseProperties.fileName") }}</div>
                  <div>{{ t("sqlServerDatabaseProperties.fileType") }}</div>
                  <div>{{ t("sqlServerDatabaseProperties.physicalPath") }}</div>
                  <div class="text-right">{{ t("sqlServerDatabaseProperties.sizeMb") }}</div>
                  <div class="text-right">{{ t("sqlServerDatabaseProperties.maxSize") }}</div>
                  <div>{{ t("sqlServerDatabaseProperties.growth") }}</div>
                </div>
                <div v-for="file in files" :key="file.fileId" class="grid grid-cols-[minmax(120px,1.2fr)_80px_minmax(150px,1.6fr)_90px_90px_150px] items-center gap-2 px-3 py-2 text-sm">
                  <div class="truncate font-medium" :title="file.name">{{ file.name }}</div>
                  <div class="text-xs text-muted-foreground">{{ file.typeDesc }}</div>
                  <div class="truncate font-mono text-xs" :title="file.physicalName">{{ file.physicalName }}</div>
                  <div class="text-right font-mono text-xs">{{ file.sizeMb }}</div>
                  <div class="text-right font-mono text-xs">{{ file.maxSizeMb ?? t("sqlServerDatabaseProperties.unlimited") }}</div>
                  <div>
                    <div class="flex items-center gap-1">
                      <Input
                        v-model="growth[file.fileId].value"
                        inputmode="decimal"
                        class="h-8 w-20 font-mono text-xs"
                        :aria-label="`${file.name} · ${t('sqlServerDatabaseProperties.growth')}`"
                        :aria-invalid="pending.invalidFiles.has(file.fileId) || undefined"
                        :aria-describedby="pending.invalidFiles.has(file.fileId) ? `${id}-growth-${file.fileId}` : undefined"
                        :disabled="editorDisabled || file.isReadOnly"
                      />
                      <Select :model-value="growth[file.fileId].mode" :disabled="editorDisabled || file.isReadOnly" @update:model-value="(mode) => setGrowthMode(file, mode as 'MB' | 'PERCENT')">
                        <SelectTrigger class="h-8 w-[72px]"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="MB">MB</SelectItem>
                          <SelectItem value="PERCENT">%</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <p v-if="pending.invalidFiles.has(file.fileId)" :id="`${id}-growth-${file.fileId}`" class="mt-1 text-xs text-destructive">{{ t(growth[file.fileId].mode === "PERCENT" ? "sqlServerFileGrowth.invalidPercent" : "sqlServerFileGrowth.invalidMb") }}</p>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <p v-if="readOnly" class="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">{{ t(current.readOnly ? "sqlServerFileGrowth.databaseReadOnly" : "sqlServerDatabaseProperties.readOnlyHint") }}</p>
          <p v-if="touchesRiskyOption" class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{{ t("sqlServerDatabaseProperties.riskyHint") }}</p>
          <div v-if="refreshRequired" role="alert" class="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <p>{{ t("sqlServerFileGrowth.saveFailed") }}</p>
            <p v-if="saveError && saveError !== t('sqlServerFileGrowth.saveFailed')">{{ saveError }}</p>
          </div>
        </template>
      </div>

      <DialogFooter class="gap-2">
        <Button v-if="loadError || refreshRequired" variant="outline" :disabled="loading || saving" @click="load">{{ t("sqlServerFileGrowth.reload") }}</Button>
        <span v-else-if="!loading && current && !invalidLevel && !pending.invalidFiles.size" class="mr-auto text-xs text-muted-foreground">{{
          pending.statements.length ? t("sqlServerDatabaseProperties.pendingChanges", { count: pending.statements.length }) : t("sqlServerDatabaseProperties.noChanges")
        }}</span>
        <Button variant="outline" @click="open = false">{{ t("common.close") }}</Button>
        <Button :disabled="!canSave" @click="save">
          <Loader2 v-if="saving" class="mr-1.5 h-4 w-4 animate-spin" />
          {{ t("common.save") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
