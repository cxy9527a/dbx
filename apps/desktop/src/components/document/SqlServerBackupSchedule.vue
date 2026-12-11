<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId } from "vue";
import { useI18n } from "vue-i18n";
import { CalendarClock } from "@lucide/vue";
import SqlServerAgentJobDialog from "@/components/admin/SqlServerAgentJobDialog.vue";
import { Button } from "@/components/ui/button";
import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import { supportsSqlServerSecurity } from "@/lib/database/sqlServerSecurity";
import type { SqlServerAgentOutcome, SqlServerAgentRequest } from "@/lib/sqlserver/sqlServerAgent";
import { useConnectionStore } from "@/stores/connectionStore";

type BackupDraft = NonNullable<InstanceType<typeof SqlServerAgentJobDialog>["$props"]["backupDraft"]>;
type BackupPlan = { draft: BackupDraft; hint: string; verify: () => Promise<void> } | { reason: string; draft?: undefined };
type SubmitJob = (request: SqlServerAgentRequest) => Promise<SqlServerAgentOutcome | undefined>;

const props = defineProps<{ connectionId: string; getBackup: () => BackupPlan }>();
const emit = defineEmits<{ saved: [name: string] }>();
const { t } = useI18n();
const store = useConnectionStore();
const id = props.connectionId;
const config = store.getConfig(id);
const fingerprint = config && connectionConfigFingerprint(config);
const hintId = useId();
const trigger = ref<InstanceType<typeof Button>>();
const editor = shallowRef<{ backupDraft: BackupDraft; canSave: () => boolean; submitJob: SubmitJob }>();
const agentReason = ref(t("sqlServerAgent.loading"));
const uncertainJob = ref("");
const listedAfterSave = ref(false);
let disposed = false;
const usesAgentToken = (sql: string) => /\$\([^)]*\)/.test(sql);
const changed = () => t("sqlServerMaintenance.backupSourceChanged");
const rejected = (reason: string): SqlServerAgentOutcome => ({ status: "rejected", reason });

function connectionProblem() {
  const live = store.getConfig(id);
  if (!live || props.connectionId !== id) return changed();
  if (live.read_only) return t("sqlServerMaintenance.readonly");
  if (!supportsSqlServerSecurity(live)) return t("sqlServerAgent.nativeRequired");
  return connectionConfigFingerprint(live) === fingerprint ? "" : changed();
}

async function readAgent(connect = false) {
  try {
    const before = connectionProblem();
    if (disposed || before) return before || changed();
    if (connect) {
      await store.ensureConnected(id, { skipIfClosedByUser: true });
      const afterConnect = connectionProblem();
      if (disposed || afterConnect) return afterConnect || changed();
    }
    const result = await api.getSqlServerAgentOverview(id);
    const afterRead = connectionProblem();
    if (disposed || afterRead) return afterRead || changed();
    if (result.status !== "available") agentReason.value = [t(`sqlServerAgent.status.${result.status}`), result.edition, result.reason].filter(Boolean).join(" ");
    else agentReason.value = result.canCreateJobs === true ? "" : t("sqlServerMaintenance.backupSchedulePermission");
    if (uncertainJob.value) listedAfterSave.value = result.jobs.some((job) => job.name === uncertainJob.value);
  } catch (cause) {
    agentReason.value = `${t("sqlServerAgent.status.error")} ${formatError(cause)}`;
  }
  return agentReason.value;
}

const reason = computed(() => {
  if (uncertainJob.value) return t(listedAfterSave.value ? "sqlServerMaintenance.backupScheduleListed" : "sqlServerMaintenance.backupScheduleUnknown", { name: uncertainJob.value });
  const access = connectionProblem() || agentReason.value;
  if (access) return access;
  const plan = props.getBackup();
  if (!plan.draft) return plan.reason;
  return usesAgentToken(plan.draft.command) ? t("sqlServerMaintenance.backupScheduleTokens") : "";
});
const hint = computed(() => {
  const plan = props.getBackup();
  return reason.value || (plan.draft ? plan.hint : "");
});

function openEditor() {
  const plan = props.getBackup();
  if (!plan.draft || !config || reason.value || editor.value) return;
  const revision = store.connectionStateRevision(id);
  function contextProblem(): string {
    const access = connectionProblem();
    if (access) return access;
    if (disposed || editor.value?.submitJob !== submitJob || store.connectionStateRevision(id) !== revision || props.getBackup() !== plan) return changed();
    return "";
  }
  let saving = false;
  const submitJob: SubmitJob = async (request) => {
    const problem = contextProblem() || reason.value;
    if (problem) return rejected(problem);
    if (saving || request.kind !== "saveJob" || request.jobId !== null || !request.name?.trim()) return rejected(changed());
    const jobName = request.name;
    const serialized = JSON.stringify(request, null, 2);
    const reviewed: typeof request = JSON.parse(serialized);
    const commands = [...reviewed.steps.map((step) => step.command), ...(reviewed.stepPlan?.steps.flatMap(({ definition }) => (definition ? [definition.command] : [])) ?? [])];
    if (commands.some(usesAgentToken)) return rejected(t("sqlServerMaintenance.backupScheduleTokens"));
    saving = true;
    try {
      return await executeWithProductionContextGuard({
        connection: config,
        scope: "connection",
        source: t("sqlServerMaintenance.scheduleBackup"),
        reviewText: [serialized, t("sqlServerAgent.columns.command"), ...commands].join("\n\n"),
        execute: async () => {
          try {
            const before = contextProblem();
            if (before) return rejected(before);
            await plan.verify();
            const blocked = (await readAgent()) || contextProblem();
            if (blocked) return rejected(blocked);
          } catch (cause) {
            return rejected(formatError(cause));
          }
          let result: SqlServerAgentOutcome | undefined;
          try {
            result = await api.applySqlServerAgent(id, reviewed);
            return result;
          } finally {
            if (!result || result.status === "unknown") {
              uncertainJob.value = jobName;
              void readAgent(true);
            }
          }
        },
      });
    } finally {
      saving = false;
    }
  };
  editor.value = { backupDraft: plan.draft, canSave: () => !saving && !contextProblem() && !reason.value, submitJob };
}

function closeEditor() {
  editor.value = undefined;
  void nextTick(() => trigger.value?.$el.focus());
}

onMounted(() => {
  void readAgent(true);
});
onBeforeUnmount(() => {
  disposed = true;
});
</script>

<template>
  <p v-if="hint" :id="hintId" class="basis-full break-words text-xs text-muted-foreground sm:order-first" role="status">{{ hint }}</p>
  <Button ref="trigger" variant="outline" :disabled="!!reason || !!editor" :aria-describedby="hint ? hintId : undefined" @click="openEditor"> <CalendarClock class="size-4" />{{ t("sqlServerMaintenance.scheduleBackup") }} </Button>
  <SqlServerAgentJobDialog v-if="editor" v-bind="editor" :connection-id="id" :connection-name="config?.name ?? ''" :job="null" :detail="null" @close="closeEditor" @saved="emit('saved', $event)" />
</template>
