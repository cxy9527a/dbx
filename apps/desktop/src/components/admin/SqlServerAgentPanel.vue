<script lang="ts">
import { reactive } from "vue";

// Jobs and Activity can be open at the same time for the same instance.
const pendingWrites = reactive(new Map<string, symbol>());
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, CalendarClock, Loader2, Pencil, Play, Plus, Power, RefreshCw, Search, Square, Trash2 } from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import SqlServerAgentCatalog from "./SqlServerAgentCatalog.vue";
import SqlServerAgentJobDialog from "@/components/admin/SqlServerAgentJobDialog.vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import {
  agentJobIsIncomplete,
  agentRunOutcome,
  agentScheduleFrequency,
  AGENT_STEP_ACTIONS,
  agentScheduleWeekdays,
  formatAgentDate,
  formatAgentDateTime,
  formatAgentDuration,
  formatAgentServerDateTime,
  formatAgentTime,
  agentExecutionState,
  type SqlServerAgentJobPermissions,
  type SqlServerAgentJob,
  type SqlServerAgentJobDetail,
  type SqlServerAgentJobSchedule,
  type SqlServerAgentJobStep,
  type SqlServerAgentOverview,
  type SqlServerAgentRequest,
  type SqlServerAgentRunOutcome,
} from "@/lib/sqlserver/sqlServerAgent";
import type { ConnectionConfig } from "@/types/database";
import { supportsSqlServerSecurity } from "@/lib/database/sqlServerSecurity";

const props = defineProps<{
  connection: ConnectionConfig;
  tabId: string;
  view?: "jobs" | "activity";
}>();

type DetailTab = "steps" | "schedules" | "history" | "activity";
type BadgeVariant = "default" | "secondary" | "destructive" | "outline";

const notificationConditions = ["never", "success", "failure", "completion"] as const;
function notificationCondition(level: number | null) {
  if (level == null) return t("sqlServerAgent.notifications.unavailable");
  const condition = notificationConditions[level];
  return condition ? t(`sqlServerAgent.notifications.${condition}`) : t("sqlServerAgent.notifications.unsupported", { level });
}

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const RELATIVE_KEYS: Record<number, "first" | "second" | "third" | "fourth" | "last"> = { 1: "first", 2: "second", 4: "third", 8: "fourth", 16: "last" };

const { t } = useI18n();
const { toast } = useToast();
const connectionStore = useConnectionStore();

const overview = ref<SqlServerAgentOverview | null>(null);
const loading = ref(false);
const error = ref("");
const search = ref("");
const selectedJobId = ref("");
const detail = ref<SqlServerAgentJobDetail | null>(null);
const detailLoading = ref(false);
const detailError = ref("");
const activeTab = ref<DetailTab>("steps");
const panelId = Symbol();
const acting = computed(() => pendingWrites.has(props.connection.id));
const actionError = ref("");
const confirmDelete = ref(false);
const catalogOpen = ref(false);
const editorOpen = ref(false);
const editorJob = ref<SqlServerAgentJob | null>(null);
const editorDetail = ref<SqlServerAgentJobDetail | null>(null);

const writable = computed(() => !props.connection.read_only && supportsSqlServerSecurity(props.connection));
const activityView = computed(() => props.view === "activity");
const ready = computed(() => writable.value && overview.value?.status === "available" && !loading.value && !detailLoading.value && !acting.value);
const canCreate = computed(() => ready.value && overview.value?.canCreateJobs === true);
function allowed(permission: keyof SqlServerAgentJobPermissions) {
  if (!ready.value || detail.value?.status !== "available" || detail.value.jobPermissions?.[permission] !== true || !selectedJob.value) return false;
  if (["canStart", "canStartAtStep", "canStop"].includes(permission) && overview.value?.service === "stopped") return false;
  return permission !== "canStop" || execution(selectedJob.value) !== "idle";
}
function execution(job: SqlServerAgentJob) {
  return agentExecutionState(job, overview.value?.service ?? "unknown");
}
const filteredJobs = computed(() => {
  const keyword = search.value.trim().toLowerCase();
  if (!keyword) return overview.value?.jobs ?? [];
  return (overview.value?.jobs ?? []).filter((job) => `${job.name} ${job.owner ?? ""}`.toLowerCase().includes(keyword));
});
const selectedJob = computed(() => overview.value?.jobs.find((job) => job.jobId === selectedJobId.value) ?? null);
const statusBanner = computed(() => {
  const current = overview.value;
  if (!current || current.status === "available") return null;
  return { title: t(`sqlServerAgent.status.${current.status}`), reason: current.reason ?? "" };
});
const serviceVariant = computed<BadgeVariant>(() => {
  if (overview.value?.service === "running") return "default";
  return overview.value?.service === "stopped" ? "destructive" : "outline";
});
const instanceLine = computed(() => [overview.value?.edition, overview.value?.productVersion].filter(Boolean).join(" · "));
const historyRows = computed(() => [...(detail.value?.history ?? [])].sort((left, right) => right.instanceId - left.instanceId));
const detailTabs = computed<{ key: DetailTab; label: string; count?: number }[]>(() => [
  { key: "steps", label: t("sqlServerAgent.tabs.steps"), count: detail.value?.steps.length },
  { key: "schedules", label: t("sqlServerAgent.tabs.schedules"), count: detail.value?.schedules.length },
  { key: "history", label: t("sqlServerAgent.tabs.history"), count: detail.value?.history.length },
  { key: "activity", label: t("sqlServerAgent.tabs.activity") },
]);

function outcomeVariant(outcome: SqlServerAgentRunOutcome): BadgeVariant {
  if (outcome === "failed") return "destructive";
  if (outcome === "succeeded") return "default";
  return "outline";
}

function outcomeLabel(status: number | null | undefined): string {
  return t(`sqlServerAgent.outcome.${agentRunOutcome(status)}`);
}

function lastRunLabel(job: SqlServerAgentJob): string {
  return formatAgentDateTime(job.lastRunDate, job.lastRunTime) || t(overview.value?.historyReason ? "sqlServerAgent.activity.unknown" : "sqlServerAgent.never");
}

function nextRunLabel(job: SqlServerAgentJob): string {
  return formatAgentDateTime(job.nextRunDate, job.nextRunTime) || t(overview.value?.schedulesReason ? "sqlServerAgent.activity.unknown" : "sqlServerAgent.never");
}

function stepFlow(action: number | null, stepId: number | null): string {
  const flow = AGENT_STEP_ACTIONS[action as keyof typeof AGENT_STEP_ACTIONS];
  if (flow === "jump") {
    if (stepId != null && Number.isInteger(stepId) && stepId > 0 && detail.value?.steps.some((step) => step.stepId === stepId)) {
      return t("sqlServerAgent.stepFlow.target", { step: stepId });
    }
    return t("sqlServerAgent.stepFlow.unknown");
  }
  return t(`sqlServerAgent.stepFlow.${flow ?? "unknown"}`);
}

function stepRetries(step: SqlServerAgentJobStep): string {
  if (!step.retryAttempts) return "";
  return t("sqlServerAgent.stepRetries", { attempts: step.retryAttempts, interval: step.retryInterval ?? 0 });
}

function weekdayLabel(day: number): string {
  return t(`sqlServerAgent.weekdays.${WEEKDAY_KEYS[day] ?? "sun"}`);
}

function relativeLabel(schedule: SqlServerAgentJobSchedule): string {
  const ordinal = t(`sqlServerAgent.relative.${RELATIVE_KEYS[schedule.freqRelativeInterval ?? 0] ?? "first"}`);
  const weekday = schedule.freqInterval != null && schedule.freqInterval >= 1 && schedule.freqInterval <= 7 ? ` ${weekdayLabel(schedule.freqInterval - 1)}` : "";
  return `${ordinal}${weekday}`;
}

function scheduleSummary(schedule: SqlServerAgentJobSchedule): string {
  const time = formatAgentTime(schedule.activeStartTime) || "00:00:00";
  const every = Math.max(1, (schedule.freqType === 4 ? schedule.freqInterval : schedule.freqRecurrenceFactor) ?? 1);
  switch (agentScheduleFrequency(schedule.freqType)) {
    case "once":
      return t("sqlServerAgent.frequency.once", { date: formatAgentDate(schedule.activeStartDate), time });
    case "daily":
      return t("sqlServerAgent.frequency.daily", { days: every, time });
    case "weekly":
      return t("sqlServerAgent.frequency.weekly", { weeks: every, days: agentScheduleWeekdays(schedule.freqInterval).map(weekdayLabel).join(", "), time });
    case "monthly":
      return t("sqlServerAgent.frequency.monthly", { months: every, day: schedule.freqInterval ?? 1, time });
    case "monthlyRelative":
      return t("sqlServerAgent.frequency.monthlyRelative", { months: every, relative: relativeLabel(schedule), time });
    case "agentStart":
      return t("sqlServerAgent.frequency.agentStart");
    case "cpuIdle":
      return t("sqlServerAgent.frequency.cpuIdle");
    default:
      return t("sqlServerAgent.frequency.unknown");
  }
}

let context = 0;
let overviewGeneration = 0;
let detailGeneration = 0;
let editorGeneration = 0;
const editorCanSave = ref<() => boolean>(() => false);
function closeEditor() {
  ++editorGeneration;
  editorOpen.value = false;
}
async function loadDetail(jobId: string) {
  const generation = ++detailGeneration;
  detailLoading.value = true;
  detail.value = null;
  detailError.value = "";
  try {
    const result = await api.getSqlServerAgentJob(props.connection.id, jobId);
    if (generation !== detailGeneration || selectedJobId.value !== jobId) return;
    if (result.jobId.toLowerCase() === jobId.toLowerCase()) detail.value = result;
    else detailError.value = t("sqlServerAgent.activity.unavailable");
  } catch (cause) {
    if (generation === detailGeneration && selectedJobId.value === jobId) detailError.value = translateBackendError(t, cause);
  } finally {
    if (generation === detailGeneration) detailLoading.value = false;
  }
}

async function selectJob(jobId: string) {
  if (selectedJobId.value === jobId && detail.value) return;
  closeEditor();
  selectedJobId.value = jobId;
  activeTab.value = activityView.value ? "activity" : "steps";
  confirmDelete.value = false;
  actionError.value = "";
  await loadDetail(jobId);
}

async function loadOverview(preferredName?: string) {
  const generation = ++overviewGeneration;
  const connectionId = props.connection.id;
  ++detailGeneration;
  detailLoading.value = false;
  detail.value = null;
  confirmDelete.value = false;
  closeEditor();
  loading.value = true;
  error.value = "";
  try {
    await connectionStore.ensureConnected(connectionId, { skipIfClosedByUser: true });
    if (generation !== overviewGeneration) return;
    const result = await api.getSqlServerAgentOverview(connectionId);
    if (generation !== overviewGeneration) return;
    overview.value = result;
    const keep = result.jobs.find((job) => job.jobId === selectedJobId.value);
    const preferred = preferredName ? result.jobs.find((job) => job.name === preferredName) : undefined;
    const next = preferred ?? keep ?? (activityView.value ? undefined : result.jobs[0]);
    if (!next) {
      selectedJobId.value = "";
      detail.value = null;
      return;
    }
    if (keep && !preferred) await loadDetail(keep.jobId);
    else await selectJob(next.jobId);
  } catch (cause) {
    if (generation !== overviewGeneration) return;
    overview.value = null;
    detail.value = null;
    error.value = translateBackendError(t, cause);
  } finally {
    if (generation === overviewGeneration) loading.value = false;
  }
}

async function runAction(request: SqlServerAgentRequest, successKey: string) {
  const generation = context;
  const connectionId = props.connection.id;
  confirmDelete.value = false;
  pendingWrites.set(connectionId, panelId);
  actionError.value = "";
  try {
    const outcome = await api.applySqlServerAgent(connectionId, request);
    if (generation !== context || selectedJobId.value !== request.jobId) return;
    if (outcome.status === "applied") toast(t(`sqlServerAgent.outcomes.${successKey}`), 2500);
    else if (outcome.status === "rejected") actionError.value = outcome.reason;
    else if (outcome.status === "serverError") actionError.value = `${outcome.code}: ${outcome.message ?? ""}`;
    else actionError.value = t("sqlServerAgent.outcomes.unknown");
  } catch (cause) {
    if (generation === context && selectedJobId.value === request.jobId) actionError.value = translateBackendError(t, cause);
  } finally {
    if (mounted && props.connection.id === connectionId) await loadOverview();
    pendingWrites.delete(connectionId);
  }
}

function startJob(stepName?: string) {
  if (!selectedJob.value || !allowed(stepName ? "canStartAtStep" : "canStart")) return;
  void runAction({ kind: "startJob", jobId: selectedJob.value.jobId, stepName: stepName ?? null }, "startAccepted");
}

function stopJob() {
  if (!selectedJob.value || !allowed("canStop")) return;
  void runAction({ kind: "stopJob", jobId: selectedJob.value.jobId }, "stopped");
}

function toggleEnabled() {
  if (!selectedJob.value || !allowed("canSetEnabled")) return;
  void runAction({ kind: "setEnabled", jobId: selectedJob.value.jobId, enabled: !selectedJob.value.enabled }, selectedJob.value.enabled ? "disabled" : "enabled");
}

function deleteJob() {
  const job = selectedJob.value;
  if (!job || !allowed("canDelete")) return;
  if (!confirmDelete.value) {
    confirmDelete.value = true;
    return;
  }
  confirmDelete.value = false;
  void runAction({ kind: "deleteJob", jobId: job.jobId }, "deleted");
}

function openEditor(job: SqlServerAgentJob | null) {
  const generation = ++editorGeneration;
  const authorized = () => generation === editorGeneration && (job ? selectedJob.value === job && allowed("canEdit") : canCreate.value);
  if (!authorized()) return;
  editorCanSave.value = authorized;
  editorJob.value = job;
  editorDetail.value = job ? detail.value : null;
  editorOpen.value = true;
}

function beginSave() {
  const connectionId = props.connection.id;
  const generation = context;
  pendingWrites.set(connectionId, panelId);
  return async () => {
    if (mounted && generation !== context && props.connection.id === connectionId) await loadOverview();
    pendingWrites.delete(connectionId);
  };
}

function onSaveError(message: string) {
  actionError.value = message;
  void loadOverview();
}

async function onSaved(jobName: string) {
  editorOpen.value = false;
  await loadOverview(jobName);
}

let mounted = true;
function invalidate() {
  ++context;
  ++overviewGeneration;
  ++detailGeneration;
  closeEditor();
  confirmDelete.value = false;
  overview.value = null;
  detail.value = null;
  detailError.value = "";
  actionError.value = "";
  selectedJobId.value = "";
  search.value = "";
}
watch(
  () => pendingWrites.get(props.connection.id),
  (writer, previous) => {
    if (writer && writer !== panelId) {
      closeEditor();
      confirmDelete.value = false;
    } else if (!writer && previous && previous !== panelId) {
      void loadOverview();
    }
  },
  { flush: "sync" },
);
watch(
  [() => props.connection.id, () => props.tabId, activityView, writable],
  () => {
    catalogOpen.value = false;
    invalidate();
    void loadOverview();
  },
  { immediate: true, flush: "sync" },
);
onBeforeUnmount(() => {
  mounted = false;
  invalidate();
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-background">
    <header class="flex flex-wrap items-center gap-3 border-b px-4 py-3">
      <CalendarClock class="h-4 w-4 shrink-0 text-muted-foreground" />
      <h2 class="text-sm font-semibold">{{ t(activityView ? "sqlServerAgent.activity.monitor" : "sqlServerAgent.title") }}</h2>
      <Badge v-if="overview" :variant="serviceVariant">{{ t(`sqlServerAgent.service.${overview.service}`) }}</Badge>
      <span v-if="instanceLine" class="truncate text-xs text-muted-foreground">{{ instanceLine }}</span>
      <div class="ms-auto flex items-center gap-2">
        <Button size="sm" variant="outline" :aria-expanded="catalogOpen" @click="catalogOpen = !catalogOpen">{{ t("sqlServerAgent.catalog.title") }}</Button>
        <template v-if="!catalogOpen">
          <div class="relative w-64">
            <Search class="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input v-model="search" class="h-8 ps-8 text-xs" :placeholder="t('sqlServerAgent.searchPlaceholder')" />
          </div>
          <Button v-if="writable" size="sm" :disabled="!canCreate" @click="openEditor(null)">
            <Plus class="h-3.5 w-3.5" />
            {{ t("sqlServerAgent.actions.newJob") }}
          </Button>
          <Button size="sm" variant="outline" :disabled="loading || acting" @click="loadOverview()">
            <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': loading }" />
            {{ t("sqlServerAgent.refresh") }}
          </Button>
        </template>
      </div>
    </header>

    <SqlServerAgentCatalog v-if="catalogOpen" :connection-id="connection.id" />
    <template v-else>
      <div v-if="error" role="alert" class="flex items-start gap-2 border-b bg-destructive/10 px-4 py-2 text-xs text-destructive">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span class="break-words">{{ error }}</span>
      </div>
      <p v-if="actionError" role="alert" class="border-b px-4 py-2 text-xs text-destructive">{{ actionError }}</p>
      <div v-if="statusBanner" role="status" class="flex items-start gap-2 border-b bg-muted/40 px-4 py-2 text-xs">
        <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <div class="min-w-0">
          <p class="font-medium">{{ statusBanner.title }}</p>
          <p v-if="statusBanner.reason" class="break-words text-muted-foreground">{{ statusBanner.reason }}</p>
        </div>
      </div>
      <p v-if="overview?.activityReason" class="border-b px-4 py-1.5 text-xs text-muted-foreground">
        {{ t("sqlServerAgent.activityUnavailable", { reason: overview.activityReason }) }}
      </p>
      <p v-if="overview?.historyReason" class="border-b px-4 py-1.5 text-xs text-muted-foreground">{{ t("sqlServerAgent.tabs.history") }} · {{ overview.historyReason }}</p>
      <p v-if="overview?.schedulesReason" class="border-b px-4 py-1.5 text-xs text-muted-foreground">{{ t("sqlServerAgent.tabs.schedules") }} · {{ overview.schedulesReason }}</p>
      <p v-if="!writable" class="border-b px-4 py-1.5 text-xs text-muted-foreground">{{ t(connection.read_only ? "sqlServerAgent.readOnly" : "sqlServerAgent.nativeRequired") }}</p>

      <div v-if="overview?.status === 'available'" class="grid min-h-0 flex-1" :class="activityView ? 'grid-rows-[minmax(140px,45%)_1fr]' : 'grid-cols-[minmax(300px,40%)_1fr]'">
        <aside class="flex min-h-0 flex-col border-e">
          <div class="flex items-center justify-between px-4 py-2 text-xs text-muted-foreground">
            <span>{{ t("sqlServerAgent.jobCount", { count: filteredJobs.length }) }}</span>
            <span v-if="overview.jobsTruncated">{{ t("sqlServerAgent.jobsTruncated", { count: overview.jobs.length }) }}</span>
          </div>
          <div class="min-h-0 flex-1 overflow-auto">
            <table class="w-full border-collapse text-xs">
              <thead class="sticky top-0 bg-muted/60 text-muted-foreground">
                <tr>
                  <th class="px-3 py-2 text-start font-medium">{{ t("sqlServerAgent.columns.name") }}</th>
                  <template v-if="activityView">
                    <th v-for="key in ['execution', 'currentStep', 'started', 'stopped', 'nextScheduled']" :key="key" class="px-3 py-2 text-start font-medium">{{ t(`sqlServerAgent.activity.${key}`) }}</th>
                  </template>
                  <template v-else>
                    <th class="px-3 py-2 text-start font-medium">{{ t("sqlServerAgent.columns.lastResult") }}</th>
                    <th class="px-3 py-2 text-start font-medium">{{ t("sqlServerAgent.columns.lastRun") }}</th>
                    <th class="px-3 py-2 text-start font-medium">{{ t("sqlServerAgent.columns.nextRun") }}</th>
                  </template>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="job in filteredJobs"
                  :key="job.jobId"
                  tabindex="0"
                  class="cursor-pointer border-t outline-none hover:bg-muted/50 focus-visible:bg-muted/60"
                  :class="{ 'bg-muted': job.jobId === selectedJobId }"
                  :aria-selected="job.jobId === selectedJobId"
                  @click="selectJob(job.jobId)"
                  @keydown.enter.prevent="selectJob(job.jobId)"
                  @keydown.space.prevent="selectJob(job.jobId)"
                >
                  <td class="px-3 py-2 align-top">
                    <div class="flex items-center gap-1.5">
                      <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="job.enabled ? 'bg-emerald-500' : 'bg-muted-foreground/40'" />
                      <span class="break-all font-medium">{{ job.name }}</span>
                    </div>
                    <p v-if="job.owner" class="truncate text-[11px] text-muted-foreground">{{ job.owner }}</p>
                  </td>
                  <template v-if="activityView">
                    <td class="px-3 py-2">{{ t(`sqlServerAgent.activity.${execution(job)}`) }}</td>
                    <td class="px-3 py-2">{{ ["running", "retrying", "suspended", "completing"].includes(execution(job)) ? job.currentExecutionStep || t("sqlServerAgent.activity.unknown") : "—" }}</td>
                    <td class="px-3 py-2">{{ formatAgentServerDateTime(job.startExecutionDate) || "—" }}</td>
                    <td class="px-3 py-2">{{ formatAgentServerDateTime(job.stopExecutionDate) || "—" }}</td>
                    <td class="px-3 py-2">{{ formatAgentServerDateTime(job.nextScheduledRunDate) || formatAgentDateTime(job.nextRunDate, job.nextRunTime) || "—" }}</td>
                  </template>
                  <template v-else>
                    <td class="px-3 py-2 align-top">
                      <Badge :variant="outcomeVariant(agentRunOutcome(job.lastRunOutcome))">{{ outcomeLabel(job.lastRunOutcome) }}</Badge>
                    </td>
                    <td class="whitespace-nowrap px-3 py-2 align-top">{{ lastRunLabel(job) }}</td>
                    <td class="whitespace-nowrap px-3 py-2 align-top">{{ nextRunLabel(job) }}</td>
                  </template>
                </tr>
              </tbody>
            </table>
            <p v-if="!filteredJobs.length" class="px-4 py-6 text-center text-xs text-muted-foreground">{{ t("sqlServerAgent.noJobs") }}</p>
          </div>
        </aside>

        <section class="flex min-h-0 flex-col">
          <div v-if="detailLoading" class="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground" role="status">
            <Loader2 class="h-3.5 w-3.5 animate-spin" />
            {{ t("sqlServerAgent.loading") }}
          </div>
          <div v-else-if="detailError" role="alert" class="px-4 py-3 text-xs text-destructive">{{ detailError }}</div>
          <p v-else-if="!selectedJob" class="px-4 py-6 text-xs text-muted-foreground">{{ t("sqlServerAgent.selectJob") }}</p>
          <template v-else>
            <div class="border-b px-4 py-3">
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="text-sm font-semibold">{{ selectedJob.name }}</h3>
                <Badge :variant="selectedJob.enabled ? 'default' : 'outline'">{{ t(selectedJob.enabled ? "sqlServerAgent.enabled" : "sqlServerAgent.disabled") }}</Badge>
                <Badge v-if="execution(selectedJob) === 'running'" variant="secondary">{{ t("sqlServerAgent.running") }}</Badge>
                <Badge v-if="overview.service !== 'stopped' && agentJobIsIncomplete(selectedJob)" variant="outline">{{ t("sqlServerAgent.incomplete") }}</Badge>
                <div v-if="writable" class="ms-auto flex flex-wrap items-center gap-1">
                  <Button size="sm" variant="outline" :disabled="!allowed('canStart')" @click="startJob()">
                    <Play class="h-3.5 w-3.5" />
                    {{ t("sqlServerAgent.actions.start") }}
                  </Button>
                  <Button size="sm" variant="outline" :disabled="!allowed('canStop')" @click="stopJob">
                    <Square class="h-3.5 w-3.5" />
                    {{ t("sqlServerAgent.actions.stop") }}
                  </Button>
                  <Button size="sm" variant="outline" :disabled="!allowed('canSetEnabled')" @click="toggleEnabled">
                    <Power class="h-3.5 w-3.5" />
                    {{ t(selectedJob.enabled ? "sqlServerAgent.actions.disable" : "sqlServerAgent.actions.enable") }}
                  </Button>
                  <Button size="sm" variant="outline" :disabled="!allowed('canEdit')" @click="openEditor(selectedJob)">
                    <Pencil class="h-3.5 w-3.5" />
                    {{ t("sqlServerAgent.actions.edit") }}
                  </Button>
                  <Button size="sm" :variant="confirmDelete ? 'destructive' : 'outline'" :disabled="!allowed('canDelete')" @click="deleteJob">
                    <Trash2 class="h-3.5 w-3.5" />
                    {{ t(confirmDelete ? "sqlServerAgent.actions.confirmDelete" : "sqlServerAgent.actions.delete") }}
                  </Button>
                </div>
              </div>
              <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                <dt class="text-muted-foreground">{{ t("sqlServerAgent.owner") }}</dt>
                <dd class="break-all">{{ selectedJob.owner || "—" }}</dd>
                <dt class="text-muted-foreground">{{ t("sqlServerAgent.category") }}</dt>
                <dd class="break-all">{{ selectedJob.category || "—" }}</dd>
                <template v-if="selectedJob.description">
                  <dt class="text-muted-foreground">{{ t("sqlServerAgent.description") }}</dt>
                  <dd class="whitespace-pre-wrap break-words">{{ selectedJob.description }}</dd>
                </template>
              </dl>
              <details v-if="!activityView" class="mt-2 text-xs">
                <summary class="cursor-pointer font-medium">{{ t("sqlServerAgent.notifications.title") }}</summary>
                <dl v-if="selectedJob.notifications" class="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  <template v-for="(setting, channel) in selectedJob.notifications" :key="channel">
                    <dt class="text-muted-foreground">{{ t(`sqlServerAgent.notifications.${channel}`) }}</dt>
                    <dd class="break-words">
                      {{ notificationCondition(setting.level) }}
                      <span v-if="setting.operator">· {{ t("sqlServerAgent.notifications.operator", { name: setting.operator }) }}</span>
                    </dd>
                  </template>
                </dl>
                <p v-else class="mt-1 text-muted-foreground">{{ t("sqlServerAgent.notifications.unavailable") }}</p>
              </details>
            </div>

            <div class="flex gap-1 border-b px-4 py-2" role="tablist">
              <Button v-for="tab in detailTabs" :key="tab.key" size="sm" role="tab" :variant="activeTab === tab.key ? 'default' : 'ghost'" :aria-selected="activeTab === tab.key" @click="activeTab = tab.key">
                {{ tab.label }}
                <span v-if="tab.count != null" class="text-[11px] opacity-70">{{ tab.count }}</span>
              </Button>
            </div>

            <div class="min-h-0 flex-1 overflow-auto p-4 text-xs">
              <div v-if="detail?.status !== 'available' && detail?.reason" role="alert" class="mb-3 text-destructive">
                {{ t("sqlServerAgent.detailError", { reason: detail.reason }) }}
              </div>

              <template v-if="activeTab === 'steps'">
                <p v-if="!detail?.steps.length" class="text-muted-foreground">{{ detail?.stepsReason || t("sqlServerAgent.noSteps") }}</p>
                <table v-else class="w-full border-collapse">
                  <thead class="text-muted-foreground">
                    <tr>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.step") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.stepName") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.type") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.database") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.flow") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.retries") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.lastResult") }}</th>
                      <th v-if="writable" class="px-2 py-1.5" />
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="step in detail.steps" :key="step.stepId" class="border-t align-top">
                      <td class="px-2 py-1.5">{{ step.stepId }}</td>
                      <td class="px-2 py-1.5 break-all">
                        {{ step.stepName || "—" }}
                        <div v-if="step.stepId === detail.startStepId" class="text-muted-foreground">{{ t("sqlServerAgent.editor.startStep") }}</div>
                      </td>
                      <td class="px-2 py-1.5">{{ step.subsystem || "—" }}</td>
                      <td class="px-2 py-1.5 break-all">{{ step.databaseName || "—" }}</td>
                      <td class="px-2 py-1.5">
                        <div>{{ stepFlow(step.onSuccessAction, step.onSuccessStepId) }}</div>
                        <div class="text-muted-foreground">{{ stepFlow(step.onFailAction, step.onFailStepId) }}</div>
                      </td>
                      <td class="px-2 py-1.5">{{ stepRetries(step) || "—" }}</td>
                      <td class="px-2 py-1.5">
                        <Badge :variant="outcomeVariant(agentRunOutcome(step.lastRunOutcome))">{{ outcomeLabel(step.lastRunOutcome) }}</Badge>
                      </td>
                      <td v-if="writable" class="px-2 py-1.5 text-end">
                        <Button v-if="step.stepName" size="sm" variant="ghost" :disabled="!allowed('canStartAtStep')" @click="startJob(step.stepName)">
                          {{ t("sqlServerAgent.actions.startFromStep") }}
                        </Button>
                      </td>
                    </tr>
                    <tr v-for="step in detail.steps" :key="`command-${step.stepId}`" class="border-b">
                      <td colspan="8" class="px-2 pb-2">
                        <p class="mb-1 text-[11px] text-muted-foreground">{{ t("sqlServerAgent.columns.command") }}</p>
                        <pre class="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-[11px]">{{ step.command || "—" }}</pre>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </template>

              <template v-else-if="activeTab === 'schedules'">
                <p v-if="!detail?.schedules.length" class="text-muted-foreground">{{ detail?.schedulesReason || t("sqlServerAgent.noSchedules") }}</p>
                <table v-else class="w-full border-collapse">
                  <thead class="text-muted-foreground">
                    <tr>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.schedule") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.frequency") }}</th>
                      <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.nextRun") }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="schedule in detail.schedules" :key="schedule.scheduleId ?? schedule.scheduleName ?? ''" class="border-t align-top">
                      <td class="px-2 py-1.5">
                        <div class="break-all font-medium">{{ schedule.scheduleName || "—" }}</div>
                        <Badge :variant="schedule.enabled ? 'default' : 'outline'">{{ t(schedule.enabled ? "sqlServerAgent.enabled" : "sqlServerAgent.disabled") }}</Badge>
                        <span v-if="schedule.sharedJobCount > 1" class="ms-1 text-[11px] text-muted-foreground">
                          {{ t("sqlServerAgent.editor.sharedSchedule", { count: schedule.sharedJobCount }) }}
                        </span>
                      </td>
                      <td class="px-2 py-1.5">{{ scheduleSummary(schedule) }}</td>
                      <td class="whitespace-nowrap px-2 py-1.5">{{ formatAgentDateTime(schedule.nextRunDate, schedule.nextRunTime) || t("sqlServerAgent.never") }}</td>
                    </tr>
                  </tbody>
                </table>
              </template>

              <template v-else-if="activeTab === 'history'">
                <p v-if="!historyRows.length" class="text-muted-foreground">{{ detail?.historyReason || t("sqlServerAgent.noHistory") }}</p>
                <template v-else>
                  <p v-if="detail?.historyTruncated" class="mb-2 text-muted-foreground">{{ t("sqlServerAgent.historyTruncated", { count: historyRows.length }) }}</p>
                  <table class="w-full border-collapse">
                    <thead class="text-muted-foreground">
                      <tr>
                        <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.time") }}</th>
                        <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.step") }}</th>
                        <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.lastResult") }}</th>
                        <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.duration") }}</th>
                        <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.retries") }}</th>
                        <th class="px-2 py-1.5 text-start font-medium">{{ t("sqlServerAgent.columns.message") }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="row in historyRows" :key="row.instanceId" class="border-t align-top">
                        <td class="whitespace-nowrap px-2 py-1.5">{{ formatAgentDateTime(row.runDate, row.runTime) || "—" }}</td>
                        <td class="px-2 py-1.5">
                          <span>{{ row.stepId === 0 ? "—" : row.stepId }}</span>
                          <span v-if="row.stepName" class="ms-1 break-all text-muted-foreground">{{ row.stepName }}</span>
                        </td>
                        <td class="px-2 py-1.5">
                          <Badge :variant="outcomeVariant(agentRunOutcome(row.runStatus))">{{ outcomeLabel(row.runStatus) }}</Badge>
                        </td>
                        <td class="whitespace-nowrap px-2 py-1.5">{{ formatAgentDuration(row.runDuration) || "—" }}</td>
                        <td class="px-2 py-1.5 tabular-nums">{{ row.retriesAttempted ?? "—" }}</td>
                        <td class="whitespace-pre-wrap break-words px-2 py-1.5">{{ row.message || "—" }}</td>
                      </tr>
                    </tbody>
                  </table>
                </template>
              </template>

              <template v-else>
                <p v-if="!detail?.activity" class="text-muted-foreground">{{ detail?.activityReason || t("sqlServerAgent.activity.none") }}</p>
                <dl v-else class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
                  <dt class="text-muted-foreground">{{ t("sqlServerAgent.activity.started") }}</dt>
                  <dd>{{ formatAgentServerDateTime(detail.activity.startExecutionDate) || "—" }}</dd>
                  <dt class="text-muted-foreground">{{ t("sqlServerAgent.activity.stopped") }}</dt>
                  <dd>{{ formatAgentServerDateTime(detail.activity.stopExecutionDate) || "—" }}</dd>
                  <dt class="text-muted-foreground">{{ t("sqlServerAgent.activity.nextScheduled") }}</dt>
                  <dd>{{ formatAgentServerDateTime(detail.activity.nextScheduledRunDate) || "—" }}</dd>
                  <dt class="text-muted-foreground">{{ t("sqlServerAgent.activity.lastStep") }}</dt>
                  <dd>
                    {{ detail.activity.lastExecutedStepId ?? "—" }}
                    <span v-if="detail.activity.lastExecutedStepDate" class="ms-2 text-muted-foreground">{{ formatAgentServerDateTime(detail.activity.lastExecutedStepDate) }}</span>
                  </dd>
                  <dt class="text-muted-foreground">{{ t("sqlServerAgent.activity.retries") }}</dt>
                  <dd>{{ detail.activity.lastRunRetries ?? "—" }}</dd>
                </dl>
              </template>
            </div>
          </template>
        </section>
      </div>
    </template>
    <SqlServerAgentJobDialog v-if="editorOpen" :connection-id="connection.id" :connection-name="connection.name" :job="editorJob" :detail="editorDetail" :can-save="editorCanSave" :begin-save="beginSave" @close="closeEditor" @saved="onSaved" @refresh="onSaveError" />
  </div>
</template>
