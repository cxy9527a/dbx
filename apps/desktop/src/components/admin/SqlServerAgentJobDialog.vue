<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowDown, ArrowUp, Loader2, Plus, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import {
  agentDateToInput,
  agentEditableFrequency,
  agentFrequencyCode,
  agentInputToDate,
  agentInputToTime,
  agentScheduleWeekdays,
  formatAgentTime,
  type SqlServerAgentEditableFrequency,
  type SqlServerAgentJob,
  type SqlServerAgentJobDetail,
  type SqlServerAgentOutcome,
  type SqlServerAgentRequest,
  type SqlServerAgentScheduleInput,
  type SqlServerAgentScheduleChange,
  AGENT_STEP_ACTIONS,
  type SqlServerAgentStepDefinition,
  type SqlServerAgentStepPlan,
} from "@/lib/sqlserver/sqlServerAgent";
import { AGENT_SCHEDULE_CATALOG_SQL, agentScheduleCatalog, agentAffectedJobsSql, agentAffectedJobs, type AgentCatalogSchedule, type AgentAffectedJob } from "@/lib/sqlserver/sqlServerAgentSchedules";

interface StepForm {
  key: number;
  sourceStepId: number | null;
  movedPast: Set<number>;
  name: string;
  subsystem: string;
  database: string;
  command: string;
  onSuccessAction: number;
  onSuccessStepId: number;
  onFailAction: number;
  onFailStepId: number;
  retryAttempts: number;
  retryInterval: number;
}

interface ScheduleForm {
  scheduleId: number | null;
  name: string;
  enabled: boolean;
  frequency: SqlServerAgentEditableFrequency;
  every: number;
  weekdays: number[];
  dayOfMonth: number;
  startDate: string;
  startTime: string;
  source: AgentCatalogSchedule | null;
  mode: "create" | "keep" | "attach" | "edit";
  affectedJobs: AgentAffectedJob[];
}

const props = defineProps<{
  connectionId: string;
  connectionName: string;
  canSave: () => boolean;
  beginSave?: () => () => Promise<void>;
  submitJob?: (request: SqlServerAgentRequest) => Promise<SqlServerAgentOutcome | undefined>;
  job: SqlServerAgentJob | null;
  detail: SqlServerAgentJobDetail | null;
  backupDraft?: { name: string; stepName: string; command: string };
}>();
const emit = defineEmits<{ close: []; saved: [jobName: string]; refresh: [message: string] }>();
let mounted = true;
onBeforeUnmount(() => {
  mounted = false;
});

const STEP_BRANCHES = [
  { action: "onSuccessAction", target: "onSuccessStepId", label: "onSuccess", targetLabel: "successTarget" },
  { action: "onFailAction", target: "onFailStepId", label: "onFail", targetLabel: "failureTarget" },
] as const;
const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const EDITABLE_FREQUENCIES: SqlServerAgentEditableFrequency[] = ["once", "daily", "weekly", "monthly", "agentStart", "cpuIdle"];

const { t } = useI18n();
const { toast } = useToast();
const e = (key: string, params: Record<string, string | number> = {}) => t(`sqlServerAgent.editor.${key}`, params);

const backupDraft = !props.job && !props.detail ? props.backupDraft : undefined;
const name = ref(props.job?.name ?? backupDraft?.name ?? "");
const description = ref(props.job?.description ?? "");
const enabled = ref(props.job?.enabled ?? true);
let nextDraftKey = -1;
const steps = ref<StepForm[]>(
  [...(props.detail?.steps ?? [])]
    .sort((a, b) => a.stepId - b.stepId)
    .map((step) => ({
      key: step.stepId,
      sourceStepId: step.stepId,
      movedPast: new Set<number>(),
      name: step.stepName ?? "",
      subsystem: step.subsystem ?? "",
      database: step.databaseName ?? "",
      command: step.command ?? "",
      onSuccessAction: step.onSuccessAction ?? 1,
      onSuccessStepId: step.onSuccessStepId ?? 0,
      onFailAction: step.onFailAction ?? 2,
      onFailStepId: step.onFailStepId ?? 0,
      retryAttempts: step.retryAttempts ?? 0,
      retryInterval: step.retryInterval ?? 0,
    })),
);
const originalDefinitions = new Map(steps.value.map((step) => [step.key, JSON.stringify(stepDefinition(step))]));
if (!props.job) {
  const step = newStep(0);
  if (backupDraft) {
    step.name = backupDraft.stepName;
    step.command = backupDraft.command;
    step.database = "master";
  }
  steps.value.push(step);
}
const startKey = ref<number>(props.job ? (props.detail?.startStepId ?? 0) : steps.value[0].key);
const stepsEditable = !props.job || (props.detail?.stepVersion != null && props.detail.stepVersion >= 0 && props.detail.startStepId != null);
const linkedIds = new Set((props.detail?.schedules ?? []).map((item) => item.scheduleId));
const schedules = ref<ScheduleForm[]>([]);
if (backupDraft) schedules.value.push(newSchedule());
const catalog = ref<AgentCatalogSchedule[]>([]);
const catalogError = ref("");
const catalogReady = ref(false);
const catalogLoading = ref(true);
const selectedScheduleId = ref<number | null>(null);
const reviewingId = ref<number | null>(null);
const saving = ref(false);
const error = ref("");
const needsReload = ref(false);
const availableSchedules = computed(() => catalog.value.filter((source) => !schedules.value.some((item) => item.scheduleId === source.id)));
const stepPlan = computed<SqlServerAgentStepPlan>(() => {
  const ordinal = new Map(steps.value.map((step, index) => [step.key, index + 1]));
  return {
    expectedVersion: props.detail?.stepVersion ?? null,
    startStepId: ordinal.get(startKey.value) ?? 0,
    steps: steps.value.map((step) => {
      const definition = stepDefinition(step);
      return {
        sourceStepId: step.sourceStepId,
        move: step.movedPast.size > 0,
        definition: isTsql(step) && JSON.stringify(definition) !== originalDefinitions.get(step.key) ? definition : null,
        onSuccessAction: step.onSuccessAction,
        onSuccessStepId: step.onSuccessAction === 4 ? (ordinal.get(step.onSuccessStepId) ?? 0) : 0,
        onFailAction: step.onFailAction,
        onFailStepId: step.onFailAction === 4 ? (ordinal.get(step.onFailStepId) ?? 0) : 0,
      };
    }),
  };
});
const originalSteps = JSON.stringify(stepPlan.value);
const stepsChanged = computed(() => JSON.stringify(stepPlan.value) !== originalSteps);
const movedNames = computed(() => steps.value.filter((_, index) => stepPlan.value.steps[index].move).map((step) => step.name));
const scheduleChanges = computed<SqlServerAgentScheduleChange[]>(() => {
  const changes: SqlServerAgentScheduleChange[] = [];
  for (const source of catalog.value) {
    if (linkedIds.has(source.id) && !schedules.value.some((item) => item.scheduleId === source.id)) changes.push({ kind: "detach", scheduleId: source.id, scheduleUid: source.uid });
  }
  for (const item of schedules.value) {
    const source = item.source;
    if (item.mode === "create") changes.push({ kind: "create", schedule: scheduleInput(item) });
    if (item.mode === "attach" && source) changes.push({ kind: "attach", scheduleId: source.id, scheduleUid: source.uid });
    if (item.mode === "edit" && source) {
      const schedule = scheduleInput(item);
      if (JSON.stringify(schedule) !== JSON.stringify(source.definition)) changes.push({ kind: "update", scheduleUid: source.uid, original: source.definition, schedule, expectedJobIds: item.affectedJobs.map((job) => job.id) });
    }
  }
  return changes;
});
const isNew = computed(() => !props.job);
const reviewedChanges = ref("");
const reviewKey = computed(() => JSON.stringify(scheduleChanges.value));
const sharedEdits = computed(() => schedules.value.filter((item) => item.affectedJobs.length > 1 && scheduleChanges.value.some((change) => change.kind === "update" && change.scheduleUid === item.source?.uid)));

function newStep(index: number): StepForm {
  return {
    key: nextDraftKey--,
    sourceStepId: null,
    movedPast: new Set<number>(),
    name: `Step ${index + 1}`,
    subsystem: "TSQL",
    database: "",
    command: "",
    onSuccessAction: 1,
    onSuccessStepId: 0,
    onFailAction: 2,
    onFailStepId: 0,
    retryAttempts: 0,
    retryInterval: 0,
  };
}

function insertStep(index: number) {
  if (!stepsEditable) return;
  let number = steps.value.length;
  while (steps.value.some((step) => step.name === `Step ${number + 1}`)) number++;
  const step = newStep(number);
  if (!steps.value.length) startKey.value = step.key;
  steps.value.splice(index, 0, step);
}

function removeStep(step: StepForm) {
  if (!stepsEditable || !isTsql(step) || steps.value.length <= 1) return;
  steps.value.splice(steps.value.indexOf(step), 1);
  if (startKey.value === step.key) startKey.value = 0;
  for (const row of steps.value) {
    row.movedPast.delete(step.key);
    if (row.onSuccessStepId === step.key) row.onSuccessStepId = 0;
    if (row.onFailStepId === step.key) row.onFailStepId = 0;
  }
}

function newSchedule(): ScheduleForm {
  const today = new Date();
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  return {
    scheduleId: null,
    name: `Schedule ${schedules.value.length + 1}`,
    enabled: true,
    frequency: "daily",
    every: 1,
    weekdays: [1],
    dayOfMonth: 1,
    startDate: date,
    startTime: "02:00",
    source: null,
    mode: "create",
    affectedJobs: [],
  };
}

function scheduleForm(source: AgentCatalogSchedule, mode: "keep" | "attach"): ScheduleForm {
  const def = source.definition;
  const frequency = agentEditableFrequency(def.freqType);
  return {
    source,
    mode,
    affectedJobs: [],
    scheduleId: source.id,
    name: def.name,
    enabled: def.enabled,
    frequency,
    every: Math.max(1, frequency === "daily" ? def.freqInterval : def.freqRecurrenceFactor),
    weekdays: agentScheduleWeekdays(def.freqInterval),
    dayOfMonth: frequency === "monthly" ? def.freqInterval : 1,
    startDate: agentDateToInput(def.activeStartDate),
    startTime: formatAgentTime(def.activeStartTime) || "00:00:00",
  };
}

async function loadCatalog() {
  try {
    const result = await api.executeQuery(props.connectionId, "msdb", AGENT_SCHEDULE_CATALOG_SQL, undefined, undefined, { maxRows: 5000, pageSize: 5000 });
    const sources = agentScheduleCatalog(result);
    if (props.detail?.schedules.some((linked) => !sources.some((item) => item.id === linked.scheduleId && (!linked.scheduleUid || item.uid === linked.scheduleUid.toLowerCase())))) throw new Error(e("incompleteSchedules"));
    catalog.value = sources;
    if (linkedIds.size) schedules.value = sources.filter((source) => linkedIds.has(source.id)).map((source) => scheduleForm(source, "keep"));
    catalogReady.value = true;
  } catch (cause) {
    catalogError.value = translateBackendError(t, cause);
  } finally {
    catalogLoading.value = false;
  }
}

onMounted(loadCatalog);

function attachSchedule() {
  const source = availableSchedules.value.find((item) => item.id === selectedScheduleId.value);
  if (!source) return;
  schedules.value.push(scheduleForm(source, linkedIds.has(source.id) ? "keep" : "attach"));
  selectedScheduleId.value = null;
}

async function reviewSchedule(item: ScheduleForm) {
  if (!props.job || !item.source || reviewingId.value !== null) return;
  const source = item.source;
  reviewingId.value = source.id;
  error.value = "";
  try {
    const result = await api.executeQuery(props.connectionId, "msdb", agentAffectedJobsSql(source.id), undefined, undefined, { maxRows: 5000, pageSize: 5000 });
    const jobs = agentAffectedJobs(result, source.jobCount, props.job.jobId);
    if (!jobs) throw new Error(e("incompleteSchedules"));
    item.affectedJobs = jobs;
    item.mode = "edit";
  } catch (cause) {
    error.value = translateBackendError(t, cause);
  } finally {
    reviewingId.value = null;
  }
}

function stepDefinition(step: StepForm): SqlServerAgentStepDefinition {
  return { name: step.name, command: step.command, database: step.database || null, retryAttempts: Number(step.retryAttempts), retryInterval: Number(step.retryInterval) };
}

function scheduleInput(item: ScheduleForm): SqlServerAgentScheduleInput {
  const original = item.source?.definition;
  const def = original
    ? { ...original, name: item.name, enabled: item.enabled }
    : {
        scheduleId: null,
        name: item.name.trim(),
        enabled: item.enabled,
        freqType: 4,
        freqInterval: 1,
        freqSubdayType: 1,
        freqSubdayInterval: 0,
        freqRelativeInterval: 0,
        freqRecurrenceFactor: 0,
        activeStartDate: 0,
        activeStartTime: 0,
        activeEndDate: 99991231,
        activeEndTime: 235959,
      };
  if (item.frequency === "preserved") return def;
  def.freqType = agentFrequencyCode(item.frequency);
  if (def.freqType !== original?.freqType) {
    def.freqInterval = 0;
    def.freqRelativeInterval = 0;
    def.freqRecurrenceFactor = 0;
    if (def.freqSubdayType === 0 || [1, 64, 128].includes(def.freqType)) {
      def.freqSubdayType = 1;
      def.freqSubdayInterval = 0;
    }
  }
  if (item.frequency === "daily") def.freqInterval = Number(item.every);
  if (item.frequency === "weekly") def.freqInterval = item.weekdays.reduce((mask, day) => mask | (1 << day), 0);
  if (item.frequency === "monthly") def.freqInterval = Number(item.dayOfMonth);
  if (item.frequency === "weekly" || item.frequency === "monthly") def.freqRecurrenceFactor = Number(item.every);
  def.activeStartDate = agentInputToDate(item.startDate);
  def.activeStartTime = agentInputToTime(item.startTime);
  return def;
}

function isTsql(step: StepForm): boolean {
  return step.subsystem.toUpperCase() === "TSQL";
}

function toggleWeekday(schedule: ScheduleForm, day: number) {
  schedule.weekdays = schedule.weekdays.includes(day) ? schedule.weekdays.filter((value) => value !== day) : [...schedule.weekdays, day].sort();
}

function moveStep(index: number, offset: number) {
  const target = index + offset;
  if (!stepsEditable || target < 0 || target >= steps.value.length || !isTsql(steps.value[index])) return;
  const neighbor = steps.value[target];
  const [step] = steps.value.splice(index, 1);
  if (step.sourceStepId !== null && neighbor.sourceStepId !== null) {
    // Moving either row back cancels the original crossing.
    if (!step.movedPast.delete(neighbor.key) && !neighbor.movedPast.delete(step.key)) step.movedPast.add(neighbor.key);
  }
  steps.value.splice(target, 0, step);
}

function validScheduleNumber(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

function validate(): string {
  if (!name.value.trim()) return e("validation.name");
  if (isNew.value || stepsChanged.value) {
    if (!stepsEditable) return e("stepMetadataUnavailable");
    if (!steps.value.length) return e("validation.noSteps");
    if (!stepPlan.value.startStepId) return e("validation.startStep");
    for (const [index, row] of stepPlan.value.steps.entries()) {
      if (row.definition) {
        if (!row.definition.name.trim()) return e("validation.stepName");
        if (!row.definition.command.trim()) return e("validation.stepCommand");
        if (![row.definition.retryAttempts, row.definition.retryInterval].every((value) => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647)) return e("validation.stepRetries");
      }
      for (const [action, target] of [
        [row.onSuccessAction, row.onSuccessStepId],
        [row.onFailAction, row.onFailStepId],
      ]) {
        if (!(action in AGENT_STEP_ACTIONS) || (action === 4 && target === 0)) return e("validation.targetStep");
        if (action === 3 && index === steps.value.length - 1) return e("validation.nextStep");
      }
    }
  }
  if (backupDraft && !schedules.value.some((schedule) => schedule.enabled)) return e("validation.backupSchedule");
  for (const schedule of schedules.value) {
    if (!schedule.name.trim()) return e("validation.scheduleName");
    if (schedule.mode === "keep" || schedule.mode === "attach" || schedule.frequency === "preserved") continue;
    if (backupDraft) {
      if (["daily", "weekly", "monthly"].includes(schedule.frequency) && !validScheduleNumber(schedule.every, 2147483647)) return e("validation.scheduleInterval");
      if (schedule.frequency === "monthly" && !validScheduleNumber(schedule.dayOfMonth, 31)) return e("validation.dayOfMonth");
    }
    if (schedule.frequency === "weekly" && !schedule.weekdays.length) return e("validation.weekdays");
    if (backupDraft || (schedule.frequency !== "agentStart" && schedule.frequency !== "cpuIdle")) {
      const minStartDate = backupDraft ? 19900101 : 1;
      if (agentInputToDate(schedule.startDate) < minStartDate || agentInputToTime(schedule.startTime) < 0) return e("validation.date");
    }
  }
  return "";
}

const openedJob = props.job && { jobId: props.job.jobId, name: name.value.trim(), description: description.value.trim(), enabled: enabled.value };

async function save() {
  if (!props.canSave() || saving.value || needsReload.value || reviewingId.value !== null || (!isNew.value && props.detail?.status !== "available")) return;
  const problem = validate();
  if (problem) {
    error.value = problem;
    return;
  }
  error.value = "";
  if (sharedEdits.value.length && reviewedChanges.value !== reviewKey.value) {
    reviewedChanges.value = reviewKey.value;
    return;
  }
  saving.value = true;
  const jobName = name.value.trim();
  const jobDescription = description.value.trim();
  const request: SqlServerAgentRequest = {
    kind: "saveJob",
    ...(openedJob
      ? {
          jobId: openedJob.jobId,
          propertyChanges: {
            ...(jobName !== openedJob.name && { name: jobName }),
            ...(jobDescription !== openedJob.description && { description: jobDescription }),
            ...(enabled.value !== openedJob.enabled && { enabled: enabled.value }),
          },
        }
      : { jobId: null, name: jobName, description: jobDescription || null, enabled: enabled.value }),
    replaceSteps: false,
    steps: [],
    ...(isNew.value || stepsChanged.value ? { stepPlan: stepPlan.value } : {}),
    replaceSchedules: false,
    schedules: [],
    scheduleChanges: scheduleChanges.value,
  };
  const release = props.beginSave?.();
  try {
    const outcome = props.submitJob ? await props.submitJob(request) : await api.applySqlServerAgent(props.connectionId, request);
    if (!mounted || !outcome) return;
    if (outcome.status === "applied") {
      toast(t("sqlServerAgent.outcomes.saved"), 2500);
      emit("saved", jobName);
      return;
    }
    const reason = outcome.status === "serverError" ? outcome.message : outcome.status === "rejected" ? outcome.reason : null;
    const stale = reason?.startsWith("DBX_STEPS_CHANGED:") ? "stepChanged" : reason?.startsWith("DBX_SCHEDULE_CHANGED:") ? "scheduleChanged" : null;
    needsReload.value = outcome.status === "unknown" || stale !== null;
    reviewedChanges.value = "";
    if (stale) error.value = e(stale);
    else if (outcome.status === "rejected") error.value = outcome.reason;
    else if (outcome.status === "serverError") error.value = `${outcome.code}: ${outcome.message ?? ""}`;
    else error.value = t("sqlServerAgent.outcomes.unknown");
    emit("refresh", error.value);
  } catch (cause) {
    needsReload.value = true;
    error.value = translateBackendError(t, cause);
    emit("refresh", error.value);
  } finally {
    await release?.();
    saving.value = false;
  }
}
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && !saving && emit('close')">
    <DialogContent class="grid-rows-[auto_minmax(0,1fr)_auto] gap-0 p-0 sm:max-w-4xl">
      <DialogHeader class="gap-1 border-b px-5 py-4 pr-12 text-left">
        <DialogTitle class="truncate">{{ isNew ? e("newTitle") : e("editTitle", { name: job?.name ?? "" }) }}</DialogTitle>
        <DialogDescription class="truncate">{{ e("description", { connection: connectionName }) }}</DialogDescription>
      </DialogHeader>

      <fieldset :disabled="saving || needsReload" class="min-h-0 min-w-0 space-y-5 overflow-auto px-5 py-4 text-xs">
        <div class="grid gap-3 sm:grid-cols-[1fr_auto]">
          <div class="grid gap-1.5">
            <Label for="dbx-agent-job-name">{{ e("name") }}</Label>
            <Input id="dbx-agent-job-name" v-model="name" class="h-8 text-xs" maxlength="128" />
          </div>
          <div class="flex items-end gap-2 pb-1">
            <Switch id="dbx-agent-job-enabled" v-model="enabled" />
            <Label for="dbx-agent-job-enabled">{{ e("enabled") }}</Label>
          </div>
          <div class="grid gap-1.5 sm:col-span-2">
            <Label for="dbx-agent-job-description">{{ e("jobDescription") }}</Label>
            <Input id="dbx-agent-job-description" v-model="description" class="h-8 text-xs" maxlength="512" />
          </div>
        </div>

        <fieldset class="min-w-0 space-y-3" :disabled="!stepsEditable">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-semibold">{{ e("steps") }}</h3>
            <Button size="sm" variant="outline" :disabled="!stepsEditable" @click="insertStep(steps.length)"> <Plus class="h-3.5 w-3.5" />{{ e("addStep") }} </Button>
          </div>
          <p v-if="!stepsEditable" class="text-muted-foreground">{{ e("stepMetadataUnavailable") }}</p>
          <div v-if="steps.length" class="flex items-center gap-2">
            <Label for="dbx-agent-start-step">{{ e("startStep") }}</Label>
            <select id="dbx-agent-start-step" v-model.number="startKey" class="h-8 max-w-full rounded-md border bg-background px-2 text-xs">
              <option :value="0" disabled>{{ e("chooseStep") }}</option>
              <option v-for="(row, i) in steps" :key="row.key" :value="row.key">{{ i + 1 }} · {{ row.name }}</option>
            </select>
          </div>
          <div v-for="(step, index) in steps" :key="step.key" data-agent-step class="space-y-2 rounded-md border p-3">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-muted-foreground">#{{ index + 1 }}</span>
              <Input v-model="step.name" class="h-8 w-56 text-xs" :readonly="!isTsql(step)" :aria-label="e('stepName')" :placeholder="e('stepName')" maxlength="128" />
              <span v-if="!isTsql(step)" class="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{{ step.subsystem }} · {{ e("preservedStep") }}</span>
              <div class="ms-auto flex items-center gap-1">
                <Button size="icon" variant="ghost" :aria-label="e('insertBefore')" :title="e('insertBefore')" @click="insertStep(index)"><Plus class="h-3.5 w-3.5" /></Button>
                <Button size="icon" variant="ghost" :disabled="!isTsql(step) || index === 0" :aria-label="e('moveUp')" @click="moveStep(index, -1)"><ArrowUp class="h-3.5 w-3.5" /></Button>
                <Button size="icon" variant="ghost" :disabled="!isTsql(step) || index === steps.length - 1" :aria-label="e('moveDown')" @click="moveStep(index, 1)"><ArrowDown class="h-3.5 w-3.5" /></Button>
                <Button size="icon" variant="ghost" :disabled="!isTsql(step) || steps.length === 1" :aria-label="e('removeStep')" @click="removeStep(step)"><Trash2 class="h-3.5 w-3.5" /></Button>
              </div>
            </div>
            <textarea v-model="step.command" rows="4" spellcheck="false" :readonly="!isTsql(step)" :aria-label="e('command')" class="w-full rounded-md border bg-transparent px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring" :placeholder="e('command')" />
            <div class="grid gap-2 sm:grid-cols-2">
              <div v-for="branch in STEP_BRANCHES" :key="branch.action" class="grid gap-1">
                <Label :for="`agent-${step.key}-${branch.action}`">{{ e(branch.label) }}</Label>
                <div class="flex flex-wrap gap-1">
                  <select :id="`agent-${step.key}-${branch.action}`" v-model.number="step[branch.action]" :aria-label="e(branch.label)" class="h-8 rounded-md border bg-background px-2 text-xs">
                    <option v-for="(label, code) in AGENT_STEP_ACTIONS" :key="code" :value="Number(code)">{{ t(`sqlServerAgent.stepFlow.${label}`) }}</option>
                  </select>
                  <select v-if="step[branch.action] === 4" v-model.number="step[branch.target]" :aria-label="e(branch.targetLabel)" class="h-8 max-w-full rounded-md border bg-background px-2 text-xs">
                    <option :value="0" disabled>{{ e("chooseStep") }}</option>
                    <option v-for="(row, i) in steps" :key="row.key" :value="row.key">{{ i + 1 }} · {{ row.name }}</option>
                  </select>
                </div>
              </div>
            </div>
            <div v-if="isTsql(step)" class="grid gap-2 sm:grid-cols-3">
              <div class="grid gap-1">
                <Label :for="`agent-${step.key}-db`">{{ e("database") }}</Label
                ><Input :id="`agent-${step.key}-db`" v-model="step.database" class="h-8 text-xs" maxlength="128" />
              </div>
              <div class="grid gap-1">
                <Label :for="`agent-${step.key}-retries`">{{ e("retryAttempts") }}</Label
                ><Input :id="`agent-${step.key}-retries`" v-model.number="step.retryAttempts" type="number" min="0" class="h-8 text-xs" />
              </div>
              <div class="grid gap-1">
                <Label :for="`agent-${step.key}-interval`">{{ e("retryInterval") }}</Label
                ><Input :id="`agent-${step.key}-interval`" v-model.number="step.retryInterval" type="number" min="0" class="h-8 text-xs" />
              </div>
            </div>
          </div>
        </fieldset>

        <section class="space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold">{{ e("schedules") }}</h3>
            <Button size="sm" variant="outline" :disabled="(catalogLoading && !backupDraft) || reviewingId !== null" @click="schedules.push(newSchedule())">
              <Plus class="h-3.5 w-3.5" />
              {{ e("addSchedule") }}
            </Button>
          </div>
          <template v-if="catalogError">
            <p role="alert" class="text-destructive">{{ catalogError }}</p>
            <ul v-if="detail?.schedules.length" class="list-inside list-disc text-muted-foreground">
              <li v-for="linked in detail.schedules" :key="linked.scheduleId ?? linked.scheduleName ?? ''">{{ linked.scheduleName || linked.scheduleId }}</li>
            </ul>
          </template>
          <p v-else-if="!catalogReady" role="status">{{ t("sqlServerAgent.loading") }}</p>
          <div v-if="availableSchedules.length" class="flex flex-wrap items-center gap-2">
            <Label for="dbx-agent-existing-schedule">{{ e("existingSchedule") }}</Label>
            <select id="dbx-agent-existing-schedule" v-model="selectedScheduleId" class="h-8 rounded-md border bg-background px-2">
              <option :value="null">—</option>
              <option v-for="item in availableSchedules" :key="item.uid" :value="item.id">{{ item.definition.name }} (#{{ item.id }})</option>
            </select>
            <Button size="sm" variant="outline" :disabled="selectedScheduleId === null || reviewingId !== null" @click="attachSchedule">{{ e("attachSchedule") }}</Button>
          </div>
          <p v-if="catalogReady && !schedules.length" class="text-muted-foreground">{{ t("sqlServerAgent.noSchedules") }}</p>
          <div v-for="(schedule, index) in schedules" :key="schedule.source?.uid ?? `new-${index}`" class="space-y-2 rounded-md border p-3">
            <div class="flex flex-wrap items-center gap-2">
              <Input v-if="schedule.mode === 'edit' || schedule.mode === 'create'" v-model="schedule.name" class="h-8 w-56 text-xs" :aria-label="e('scheduleName')" maxlength="128" />
              <span v-else class="font-medium">{{ schedule.name }}</span>
              <Switch v-if="schedule.mode === 'edit' || schedule.mode === 'create'" v-model="schedule.enabled" :aria-label="e('enabled')" />
              <span>{{ t(schedule.enabled ? "sqlServerAgent.enabled" : "sqlServerAgent.disabled") }}</span>
              <span v-if="schedule.source && schedule.source.jobCount > 1" class="text-muted-foreground">{{ e("sharedSchedule", { count: schedule.source.jobCount }) }}</span>
              <Button v-if="schedule.mode === 'keep'" size="sm" variant="outline" :disabled="reviewingId !== null" @click="reviewSchedule(schedule)">{{ e("editSchedule") }}</Button>
              <Button size="sm" variant="ghost" class="ms-auto" :disabled="reviewingId !== null" @click="schedules.splice(index, 1)">{{ e(schedule.mode === "create" ? "removeSchedule" : "detachSchedule") }}</Button>
            </div>
            <ul v-if="schedule.affectedJobs.length" class="flex flex-wrap gap-x-3 text-muted-foreground" :aria-label="e('affectedJobs')">
              <li class="font-medium">{{ e("affectedJobs") }}</li>
              <li v-for="job in schedule.affectedJobs" :key="job.id">{{ job.name }}</li>
            </ul>
            <p v-if="schedule.mode === 'edit' && schedule.frequency === 'preserved'" class="text-muted-foreground">{{ e("unsupportedSchedule") }}</p>
            <div v-if="(schedule.mode === 'edit' || schedule.mode === 'create') && schedule.frequency !== 'preserved'" class="grid gap-2 sm:grid-cols-4">
              <div class="grid gap-1">
                <Label>{{ e("frequency") }}</Label>
                <select v-model="schedule.frequency" :aria-label="e('frequency')" class="h-8 rounded-md border bg-background px-2 text-xs">
                  <option v-for="frequency in EDITABLE_FREQUENCIES" :key="frequency" :value="frequency">{{ t(`sqlServerAgent.frequencies.${frequency}`) }}</option>
                </select>
              </div>
              <div v-if="['daily', 'weekly', 'monthly'].includes(schedule.frequency)" class="grid gap-1">
                <Label>{{ e("every") }}</Label>
                <Input v-model.number="schedule.every" type="number" min="1" class="h-8 text-xs" />
              </div>
              <div v-if="schedule.frequency === 'monthly'" class="grid gap-1">
                <Label>{{ e("dayOfMonth") }}</Label>
                <Input v-model.number="schedule.dayOfMonth" type="number" min="1" max="31" class="h-8 text-xs" />
              </div>
              <div v-if="schedule.frequency !== 'agentStart' && schedule.frequency !== 'cpuIdle'" class="grid grid-cols-2 gap-1">
                <div class="grid gap-1">
                  <Label>{{ e("startDate") }}</Label>
                  <Input v-model="schedule.startDate" type="date" class="h-8 text-xs" />
                </div>
                <div class="grid gap-1">
                  <Label>{{ e("startTime") }}</Label>
                  <Input v-model="schedule.startTime" type="time" step="1" class="h-8 text-xs" />
                </div>
              </div>
              <div v-if="schedule.frequency === 'weekly'" class="grid gap-1 sm:col-span-4">
                <Label>{{ e("weekdays") }}</Label>
                <div class="flex flex-wrap gap-1">
                  <Button v-for="(key, day) in WEEKDAY_KEYS" :key="key" size="sm" :variant="schedule.weekdays.includes(day) ? 'default' : 'outline'" :aria-pressed="schedule.weekdays.includes(day)" @click="toggleWeekday(schedule, day)">
                    {{ t(`sqlServerAgent.weekdays.${key}`) }}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <p v-if="movedNames.length" class="text-muted-foreground">{{ e("moveWarning") }} {{ movedNames.join(", ") }}</p>
        <div v-if="sharedEdits.length && reviewedChanges === reviewKey" role="status" class="space-y-1 rounded-md border p-3">
          <h3 class="font-semibold">{{ e("affectedJobs") }}</h3>
          <p v-for="item in sharedEdits" :key="item.scheduleId!">{{ item.name }} · {{ item.affectedJobs.map((job) => job.name).join(", ") }}</p>
        </div>
        <p v-if="error" role="alert" class="break-words text-destructive">{{ error }}</p>
        <p v-if="needsReload">{{ e("reopen") }}</p>
      </fieldset>

      <DialogFooter class="m-0 flex-row flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
        <Button size="sm" variant="outline" :disabled="saving" @click="emit('close')">{{ e("cancel") }}</Button>
        <Button size="sm" :disabled="!canSave() || saving || needsReload || reviewingId !== null" @click="save">
          <Loader2 v-if="saving" class="h-3.5 w-3.5 animate-spin" />
          {{ saving ? e("saving") : sharedEdits.length ? e(reviewedChanges === reviewKey ? "confirmShared" : "reviewShared") : e("save") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
