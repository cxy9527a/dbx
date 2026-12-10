<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, ShieldCheck } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/composables/useToast";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { formatError } from "@/lib/backend/errorUtils";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import {
  changedSqlServerMemberships,
  isSupportedSqlServerSecurityInstance,
  sqlServerConnectPermissions,
  listSqlServerExplicitPermissions,
  listSqlServerLoginOptions,
  listSqlServerMemberships,
  listSqlServerPrincipals,
  listSqlServerSecurableOptions,
  readSqlServerDatabaseMapping,
  sqlServerPermissionKey,
  supportsSqlServerSecurity,
  validSqlServerLoginPassword,
  validSqlServerSecurityName,
  type SqlServerConnectAction,
  type SqlServerDatabaseMapping,
  type SqlServerExplicitPermission,
  type SqlServerLoginChange,
  type SqlServerMappingChange,
  type SqlServerPermissionAction,
  type SqlServerPermissionChange,
  type SqlServerPermissionTarget,
  type SqlServerPrincipal,
  type SqlServerSecurityChange,
  type SqlServerSecuritySource,
} from "@/lib/database/sqlServerSecurity";
import { useConnectionStore } from "@/stores/connectionStore";

const { source } = defineProps<{ source: SqlServerSecuritySource }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const { toast } = useToast();
const store = useConnectionStore();
const uid = useId();
const s = (key: string, params: Record<string, string | number> = {}) => t(`sqlServerSecurity.${key}`, params);
const loginMode = source.kind === "login";
const editing = !!source.principal;
const connection = computed(() => store.getConfig(source.connectionId));
const loadedConnection = ref("");
const currentConnection = computed(() => (connection.value ? connectionConfigFingerprint(connection.value) : ""));
const connectionChanged = computed(() => !!loadedConnection.value && loadedConnection.value !== currentConnection.value);
const current = ref<SqlServerPrincipal>();
const loaded = ref(false);
const loading = ref(false);
const pending = ref(false);
const loadError = ref("");
const error = ref("");
const unknownOutcome = ref(false);
const name = ref(source.principal?.name ?? "");
const tab = ref("general");
const options = ref<Awaited<ReturnType<typeof listSqlServerLoginOptions>>>({ databases: [], languages: [] });
const related = ref<SqlServerPrincipal[]>([]);
const originalMembership = ref<string[]>([]);
const membership = ref<string[]>([]);
const members = computed(() => {
  const byName = new Map(related.value.filter((principal) => principal.id !== current.value?.id || loginMode).map((principal) => [principal.name, principal]));
  return [...new Set([...byName.keys(), ...originalMembership.value, ...(loginMode ? ["public"] : [])])].map((memberName) => ({
    name: memberName,
    available: memberName !== "public" && byName.has(memberName) && (loginMode || !byName.get(memberName)?.protected),
  }));
});
const memberChanges = computed(() =>
  changedSqlServerMemberships(
    members.value.filter((member) => member.available).map((member) => member.name),
    originalMembership.value,
    membership.value,
  ),
);
const writable = computed(() => supportsSqlServerSecurity(connection.value) && !connection.value?.read_only && loaded.value && !connectionChanged.value && !current.value?.protected);
const canDrop = computed(() => writable.value && !!current.value && !current.value.fixed && (loginMode || originalMembership.value.length === 0));
const database = ref("master");
const language = ref("");
const policy = ref(true);
const expiration = ref(false);
const mustChange = ref(false);
const enabled = ref(true);
const connect = ref<SqlServerConnectAction | "">("");
const changePassword = ref(!editing);
const password = ref("");
const passwordConfirmation = ref("");
const oldPassword = ref("");
const reenterOldPassword = ref(false);
const canSendPassword = isTauriRuntime() || globalThis.isSecureContext === true;
const passwordMatches = computed(() => password.value === passwordConfirmation.value);
const passwordValid = computed(() => !loginMode || !changePassword.value || (canSendPassword && validSqlServerLoginPassword(password.value) && passwordMatches.value && (oldPassword.value ? validSqlServerLoginPassword(oldPassword.value) : !reenterOldPassword.value)));
const validName = computed(() => validSqlServerSecurityName(name.value) && (editing || (name.value.trimEnd().toLowerCase() !== "public" && !name.value.startsWith("##") && (!loginMode || !name.value.includes("\\")))));
const databaseOptions = computed(() => [...new Set([database.value, ...(current.value?.defaultDatabase ? [current.value.defaultDatabase] : []), ...options.value.databases.filter((db) => !db.temp).map((db) => db.name)])].filter(Boolean));
const languageOptions = computed(() => [...new Set([...(current.value?.defaultLanguage ? [current.value.defaultLanguage] : []), ...options.value.languages])]);
const checkPolicy = computed({
  get: () => policy.value,
  set: (value: boolean) => {
    policy.value = value;
    if (!value) {
      expiration.value = false;
      mustChange.value = false;
    }
  },
});
const checkExpiration = computed({
  get: () => expiration.value,
  set: (value: boolean) => {
    expiration.value = value;
    if (!value) mustChange.value = false;
  },
});

interface MappingDraft {
  before: SqlServerDatabaseMapping;
  mapped: boolean;
  user: string;
  schema: string;
  roles: string[];
}
const mappingDatabase = ref("");
const mappings = reactive(new Map<string, MappingDraft>());
const mapping = computed(() => mappings.get(mappingDatabase.value));
const mappingDatabaseOptions = computed(() => options.value.databases.filter((db) => !db.temp));
const mappingEditable = computed(() => writable.value && mapping.value?.before.verified && !mappingDatabaseOptions.value.find((db) => db.name === mappingDatabase.value)?.readOnly && (!mapping.value.before.user || mapping.value.before.editable));
const mappingLoading = ref(false);
const mappingError = ref("");
let mappingLoadId = 0;

const mappingChanges = computed(() => {
  const changes: SqlServerMappingChange[] = [];
  let invalid = false;
  for (const [db, draft] of mappings) {
    const before = draft.before;
    if (!draft.mapped) {
      if (before.user) changes.push({ database: db, user: before.user, action: "drop" });
      continue;
    }
    const roles = changedSqlServerMemberships(
      before.roles.filter((role) => role.editable).map((role) => role.name),
      before.roles.filter((role) => role.member).map((role) => role.name),
      draft.roles,
    );
    const user = before.user || draft.user || name.value;
    const schemaChanged = draft.schema !== before.defaultSchema;
    if (!before.user || schemaChanged || roles.length) {
      if (!validSqlServerSecurityName(user) || (draft.schema && !validSqlServerSecurityName(draft.schema))) invalid = true;
      changes.push({ database: db, user, action: before.user ? "keep" : "create", defaultSchema: schemaChanged ? draft.schema || "dbo" : undefined, roles });
    }
  }
  return { changes, invalid };
});

const explicit = ref<SqlServerExplicitPermission[]>([]);
const connectEntries = computed(() => sqlServerConnectPermissions(explicit.value));
const connectEntry = computed<SqlServerExplicitPermission | undefined>(() => connectEntries.value[0]);
const connectBefore = computed<SqlServerPermissionAction | "none" | "mixed">(() => (!editing ? "grant" : connectEntries.value.length > 1 ? "mixed" : (connectEntry.value?.action ?? "none")));
const canChangeConnect = computed(() => writable.value && connectBefore.value !== "mixed" && (!connectEntry.value || !!connectEntry.value.grantor));
const visibleExplicit = computed(() => explicit.value.filter((item) => !connectEntries.value.includes(item)));
const permissions = ref<SqlServerPermissionChange[]>([]);
const targets = ["server", "login", "role", "endpoint"] as const;
const permissionTarget = ref<SqlServerPermissionTarget>("server");
const permissionName = ref("");
const targetName = ref("");
const permissionAction = ref<SqlServerPermissionAction>("grant");
const securableOptions = ref<Awaited<ReturnType<typeof listSqlServerSecurableOptions>>>({ permissions: [], targets: [] });
const securableLoading = ref(false);
const securableError = ref("");
let securableLoadId = 0;
const queuedPermission = computed<SqlServerPermissionChange | undefined>(() => {
  if (!securableOptions.value.permissions.includes(permissionName.value) || (permissionTarget.value !== "server" && !securableOptions.value.targets.includes(targetName.value))) return undefined;
  const item: SqlServerPermissionChange = { target: permissionTarget.value, targetName: permissionTarget.value === "server" ? undefined : targetName.value, permission: permissionName.value, action: permissionAction.value };
  const matches = explicit.value.filter((entry) => sqlServerPermissionKey(entry) === sqlServerPermissionKey(item));
  const original = matches[0];
  if (matches.length > 1 || (original && !original.grantor) || (original?.action === "grantOption" && item.action === "grant") || (!original && item.action === "revoke")) return undefined;
  return { ...item, grantor: original?.grantor };
});

const change = computed<SqlServerSecurityChange | undefined>(() => {
  if (!writable.value || !validName.value || !passwordValid.value || mappingChanges.value.invalid) return undefined;
  if (!loginMode) {
    return !editing || memberChanges.value.length ? { kind: "saveRole", name: name.value, principalId: current.value?.id, members: memberChanges.value } : undefined;
  }
  const request: SqlServerLoginChange = { kind: "saveLogin", name: name.value, principalId: current.value?.id };
  if (database.value !== current.value?.defaultDatabase && database.value) request.defaultDatabase = database.value;
  if (language.value !== current.value?.defaultLanguage && language.value) request.defaultLanguage = language.value;
  if (!editing || policy.value !== current.value?.checkPolicy || expiration.value !== current.value?.checkExpiration) request.policy = { checkPolicy: policy.value, checkExpiration: expiration.value };
  if (changePassword.value && mustChange.value && !oldPassword.value) request.mustChange = true;
  if (enabled.value === current.value?.disabled || (!editing && !enabled.value)) request.enabled = enabled.value;
  if (canChangeConnect.value && connect.value && connect.value !== connectBefore.value) {
    request.connect = connect.value;
    if (connectEntry.value?.grantor) request.connectGrantor = connectEntry.value.grantor;
  }
  if (memberChanges.value.length) request.roles = memberChanges.value;
  if (mappingChanges.value.changes.length) request.mappings = mappingChanges.value.changes;
  if (permissions.value.length) request.permissions = permissions.value;
  return !editing || changePassword.value || Object.keys(request).length > 3 ? request : undefined;
});
const review = ref<{ request: SqlServerSecurityChange; password: boolean; lines: string[] }>();
const title = computed(() => (review.value ? s("review") : editing ? s(loginMode ? "loginProperties" : "roleProperties", { name: name.value }) : s(loginMode ? "newLogin" : "newRole")));
const selectClass = "h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";
const checkClass = "size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-ring";

function clearPassword(requireCurrentPassword = false) {
  password.value = "";
  passwordConfirmation.value = "";
  oldPassword.value = "";
  reenterOldPassword.value = requireCurrentPassword;
}

async function load() {
  loading.value = true;
  loadError.value = "";
  loaded.value = false;
  try {
    if (!supportsSqlServerSecurity(connection.value)) throw new Error(s("unsupported"));
    await store.ensureConnected(source.connectionId);
    loadedConnection.value = currentConnection.value;
    const { principal, connectionId, kind } = source;
    if (!(await isSupportedSqlServerSecurityInstance(connectionId))) throw new Error(s("unsupported"));
    const [principals, others, direct, loginOptions, grants] = await Promise.all([
      editing ? listSqlServerPrincipals(connectionId, kind) : [],
      loginMode ? listSqlServerPrincipals(connectionId, "role") : Promise.all([listSqlServerPrincipals(connectionId, "login"), listSqlServerPrincipals(connectionId, "role")]).then(([logins, roles]) => [...logins, ...roles.filter((role) => !role.fixed && !role.protected)]),
      principal ? listSqlServerMemberships(connectionId, kind, principal) : [],
      loginMode ? listSqlServerLoginOptions(connectionId) : undefined,
      loginMode && principal ? listSqlServerExplicitPermissions(connectionId, principal.id) : [],
    ]);
    current.value = principals.find((item) => item.id === principal?.id && item.name === principal?.name);
    if (editing && !current.value) throw new Error(s("principalMissing"));
    related.value = others;
    originalMembership.value = direct;
    membership.value = loginMode ? [...new Set([...direct, "public"])] : [...direct];
    explicit.value = grants;
    if (loginOptions) options.value = loginOptions;
    database.value = current.value?.defaultDatabase || (editing ? "" : "master");
    language.value = current.value?.defaultLanguage ?? "";
    policy.value = current.value?.checkPolicy ?? true;
    expiration.value = current.value?.checkExpiration ?? false;
    enabled.value = !current.value?.disabled;
    loaded.value = true;
  } catch (e) {
    loadError.value = formatError(e);
  } finally {
    loading.value = false;
  }
}

async function loadMapping() {
  const id = ++mappingLoadId;
  const db = mappingDatabase.value;
  mappingLoading.value = !!db && !mappings.has(db);
  mappingError.value = "";
  if (!mappingLoading.value) return;
  try {
    const before = await readSqlServerDatabaseMapping(source.connectionId, db, source.principal);
    if (mappingLoadId !== id) return;
    mappings.set(db, { before, mapped: !!before.user, user: before.user, schema: before.defaultSchema, roles: before.roles.filter((role) => role.member).map((role) => role.name) });
  } catch (e) {
    if (mappingLoadId === id) mappingError.value = formatError(e);
  } finally {
    if (mappingLoadId === id) mappingLoading.value = false;
  }
}

async function loadSecurableOptions() {
  const id = ++securableLoadId;
  const target = permissionTarget.value;
  permissionName.value = "";
  targetName.value = "";
  securableOptions.value = { permissions: [], targets: [] };
  securableLoading.value = true;
  securableError.value = "";
  try {
    const result = await listSqlServerSecurableOptions(source.connectionId, target);
    if (id === securableLoadId) securableOptions.value = result;
  } catch (e) {
    if (id === securableLoadId) securableError.value = formatError(e);
  } finally {
    if (id === securableLoadId) securableLoading.value = false;
  }
}

function queuePermission(item: SqlServerPermissionChange) {
  const key = sqlServerPermissionKey(item);
  permissions.value = permissions.value.filter((existing) => sqlServerPermissionKey(existing) !== key);
  const original = explicit.value.find((existing) => sqlServerPermissionKey(existing) === key);
  if (item.action !== (original?.action ?? "revoke")) permissions.value.push(item);
}

function canRevokePermission(item: SqlServerExplicitPermission) {
  return !!item.grantor && item.action !== "revoke" && (item.target === "server" || (item.target !== "availabilityGroup" && !!item.targetName)) && explicit.value.filter((entry) => sqlServerPermissionKey(entry) === sqlServerPermissionKey(item)).length === 1;
}

function permissionTargetLabel(item: SqlServerPermissionChange) {
  return `${s(`target.${item.target}`)}${item.targetName ? ` · ${item.targetName}` : ""}`;
}

function describeMembership(item: { name: string; add: boolean }) {
  return s(item.add ? "addMembership" : "removeMembership", { name: item.name });
}

function openReview(drop = false) {
  if (pending.value || !writable.value) return;
  const request: SqlServerSecurityChange | undefined = drop && canDrop.value && current.value ? { kind: loginMode ? "dropLogin" : "dropRole", name: current.value.name, principalId: current.value.id } : drop ? undefined : change.value;
  if (!request) return;
  const params = { name: request.name };
  const lines = [s(request.kind === "saveLogin" ? (editing ? "updateLogin" : "createLogin") : request.kind === "saveRole" ? (editing ? "updateRole" : "createRole") : request.kind, params)];
  const withPassword = request.kind === "saveLogin" && changePassword.value;
  if (request.kind === "saveLogin") {
    if (withPassword) lines.push(s("passwordHidden"));
    if (request.mustChange) lines.push(s("mustChange"));
    if (request.defaultDatabase) lines.push(`${s("defaultDatabase")} · ${request.defaultDatabase}`);
    if (request.defaultLanguage) lines.push(`${s("defaultLanguage")} · ${request.defaultLanguage}`);
    if (request.policy) lines.push(`${s("checkPolicy")}: ${s(request.policy.checkPolicy ? "on" : "off")} · ${s("checkExpiration")}: ${s(request.policy.checkExpiration ? "on" : "off")}`);
    if (request.enabled !== undefined) lines.push(s(request.enabled ? "enabled" : "disabled"));
    if (request.connect) lines.push(`CONNECT SQL · ${s(`action.${request.connect}`)}${request.connectGrantor ? ` · ${s("grantor")}: ${request.connectGrantor}` : ""}`);
    lines.push(...(request.roles ?? []).map(describeMembership));
    for (const item of request.mappings ?? []) {
      lines.push(s(`mappingAction.${item.action}`, { database: item.database, user: item.user }));
      if (item.defaultSchema) lines.push(`${s("defaultSchema")} · ${item.defaultSchema}`);
      lines.push(...(item.roles ?? []).map(describeMembership));
    }
    for (const item of request.permissions ?? []) lines.push(`${s(`action.${item.action}`)} · ${permissionTargetLabel(item)} · ${item.permission}${item.grantor ? ` · ${s("grantor")}: ${item.grantor}` : ""}`);
  } else if (request.kind === "saveRole") {
    lines.push(...(request.members ?? []).map(describeMembership));
  } else {
    lines.push(s(request.kind === "dropLogin" ? "dropLoginHint" : "dropRoleHint"));
  }
  error.value = "";
  review.value = { request, password: withPassword, lines };
  void nextTick(() => document.getElementById(`${uid}-review`)?.focus());
}

function back() {
  review.value = undefined;
  void nextTick(() => document.getElementById(`${uid}-review-button`)?.focus());
}

async function apply() {
  const decision = review.value;
  if (!decision || !writable.value || pending.value || unknownOutcome.value || (decision.password && !passwordValid.value)) return;
  pending.value = true;
  error.value = "";
  try {
    const result = await executeWithProductionContextGuard({
      connection: connection.value,
      scope: "connection",
      source: s("security"),
      reviewText: decision.lines.join("\n"),
      execute: async () => {
        if (!writable.value) return undefined;
        const usedOldPassword = decision.password && !!oldPassword.value;
        try {
          return await api.applySqlServerSecurity(source.connectionId, decision.request.kind === "saveLogin" && decision.password ? { ...decision.request, password: password.value, oldPassword: oldPassword.value || undefined } : decision.request);
        } finally {
          clearPassword(usedOldPassword);
        }
      },
    });
    if (result === undefined) return;
    if (result?.status === "applied") {
      toast(s("saved"));
      emit("close");
      void store.refreshSqlServerSecurityPrincipals(source.connectionId, source.kind).catch(() => toast(s("refreshFailed")));
      return;
    }
    review.value = undefined;
    if (result?.status === "serverError") error.value = result.code === 51026 ? s("unsupported") : s(result.code === 4611 ? "delegatedPermissions" : "serverError", { code: result.code });
    else if (result?.status === "encryptionRequired") error.value = s("databaseEncryptionRequired");
    else if (result?.status === "rejected") error.value = result.reason ?? s("rejected");
    else return markUnknownOutcome();
    if (decision.password) {
      tab.value = "general";
      void nextTick(() => document.getElementById(`${uid}-password`)?.focus());
    }
  } catch {
    markUnknownOutcome();
  } finally {
    pending.value = false;
  }
}

function markUnknownOutcome() {
  error.value = s("unknownOutcome");
  unknownOutcome.value = true;
  review.value = undefined;
}

function close() {
  if (pending.value) return;
  clearPassword();
  emit("close");
}

const loginTabs = ["general", "serverRoles", "userMapping", "securables", "status"];
watch(mappingDatabase, loadMapping);
watch([tab, permissionTarget, writable], ([page, , canWrite]) => {
  if (page === "securables" && canWrite) void loadSecurableOptions();
});
onMounted(load);
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && close()">
    <DialogContent class="grid-rows-[auto_minmax(0,1fr)_auto] gap-0 p-0 sm:max-w-3xl" :show-close-button="!pending" @pointer-down-outside.prevent @escape-key-down="(event) => pending && event.preventDefault()">
      <DialogHeader class="gap-1 border-b px-5 py-4 pr-12 text-left">
        <DialogTitle class="flex min-w-0 items-center gap-2">
          <ShieldCheck class="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span :id="`${uid}-review`" tabindex="-1" class="truncate" :title="title">{{ title }}</span>
        </DialogTitle>
        <DialogDescription class="truncate">{{ connection?.name }} · SQL Server</DialogDescription>
      </DialogHeader>

      <div class="min-h-0 min-w-0 overflow-auto px-5 py-4">
        <div v-if="loading" class="flex items-center gap-2 py-6 text-muted-foreground" role="status"><Loader2 class="size-4 animate-spin" />{{ s("loading") }}</div>
        <div v-else-if="loadError" role="alert" class="grid gap-3">
          <p class="break-words text-destructive">{{ loadError }}</p>
          <Button size="sm" variant="outline" class="justify-self-start" @click="load">{{ s("retry") }}</Button>
        </div>
        <template v-else-if="loaded">
          <p v-if="error" class="mb-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive" role="alert">{{ error }}</p>
          <div v-if="review" class="grid gap-3" role="region" :aria-label="s('review')">
            <p class="text-muted-foreground">{{ s("reviewHint") }}</p>
            <ul class="grid gap-2 rounded-md border bg-muted/30 px-6 py-3">
              <li v-for="(line, index) in review.lines" :key="index" class="list-disc break-words">{{ line }}</li>
            </ul>
          </div>
          <template v-else>
            <p v-if="!writable" class="mb-3 rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">{{ s(connectionChanged ? "connectionChanged" : current?.protected ? "protected" : "readOnly") }}</p>
            <Tabs v-if="loginMode" v-model="tab" class="min-w-0 gap-4">
              <TabsList class="h-auto w-full flex-wrap justify-start gap-1" :aria-label="s('loginPages')">
                <TabsTrigger v-for="page in loginTabs" :key="page" :value="page" class="min-h-7 flex-none px-2.5">{{ s(page) }}</TabsTrigger>
              </TabsList>
              <TabsContent value="general" class="grid gap-4">
                <div class="grid gap-1.5">
                  <Label :for="`${uid}-name`">{{ s("loginName") }}</Label>
                  <Input :id="`${uid}-name`" v-model="name" :readonly="editing || !writable" :maxlength="128" :aria-invalid="!!name && !validName" />
                  <span class="text-xs text-muted-foreground">{{ current?.typeDescription || s("sqlAuthentication") }}</span>
                </div>
                <fieldset v-if="writable" class="grid min-w-0 gap-3 rounded-md border px-3 pb-3">
                  <legend class="px-1 text-xs font-medium">{{ s("passwordSettings") }}</legend>
                  <label v-if="editing" class="flex items-center gap-2"><input v-model="changePassword" type="checkbox" :class="checkClass" @change="!changePassword && clearPassword()" />{{ s("changePassword") }}</label>
                  <p v-if="changePassword && !canSendPassword" class="text-xs text-destructive">{{ s("secureConnectionRequired") }}</p>
                  <div v-if="changePassword" class="grid gap-3 sm:grid-cols-2">
                    <div class="grid gap-1.5">
                      <Label :for="`${uid}-password`">{{ s("password") }}</Label
                      ><Input :id="`${uid}-password`" v-model="password" type="password" maxlength="128" autocomplete="new-password" :disabled="!canSendPassword" />
                    </div>
                    <div class="grid gap-1.5">
                      <Label :for="`${uid}-confirm`">{{ s("confirmPassword") }}</Label
                      ><Input :id="`${uid}-confirm`" v-model="passwordConfirmation" type="password" maxlength="128" autocomplete="new-password" :disabled="!canSendPassword" :aria-invalid="!!passwordConfirmation && !passwordMatches" />
                    </div>
                    <div v-if="editing" class="grid gap-1.5">
                      <Label :for="`${uid}-old-password`">{{ s(reenterOldPassword ? "reenterOldPassword" : "oldPassword") }}</Label
                      ><Input
                        :id="`${uid}-old-password`"
                        v-model="oldPassword"
                        :required="reenterOldPassword"
                        type="password"
                        maxlength="128"
                        autocomplete="current-password"
                        :disabled="!canSendPassword"
                        :aria-invalid="!!oldPassword && !validSqlServerLoginPassword(oldPassword)"
                        :aria-describedby="`${uid}-old-password-error`"
                        @update:model-value="(value) => value && (mustChange = false)"
                      />
                      <p v-if="oldPassword && !validSqlServerLoginPassword(oldPassword)" :id="`${uid}-old-password-error`" class="text-xs text-destructive">{{ s("invalidPassword") }}</p>
                    </div>
                    <p v-if="password && (!validSqlServerLoginPassword(password) || !passwordMatches)" class="text-xs text-destructive sm:col-span-2">{{ s(!validSqlServerLoginPassword(password) ? "invalidPassword" : "passwordMismatch") }}</p>
                  </div>
                  <label class="flex items-center gap-2"><input v-model="checkPolicy" type="checkbox" :class="checkClass" />{{ s("checkPolicy") }}</label>
                  <label class="flex items-center gap-2"><input v-model="checkExpiration" type="checkbox" :class="checkClass" :disabled="!policy" />{{ s("checkExpiration") }}</label>
                  <label v-if="changePassword" class="flex items-center gap-2"><input v-model="mustChange" type="checkbox" :class="checkClass" :disabled="!policy || !expiration || !!oldPassword" />{{ s("mustChange") }}</label>
                </fieldset>
                <div v-else-if="current?.type === 'S'" class="grid gap-2 rounded-md border p-3 text-sm">
                  <label class="flex items-center gap-2"><input :checked="policy" disabled type="checkbox" :class="checkClass" />{{ s("checkPolicy") }}</label>
                  <label class="flex items-center gap-2"><input :checked="expiration" disabled type="checkbox" :class="checkClass" />{{ s("checkExpiration") }}</label>
                </div>
                <div class="grid gap-3 sm:grid-cols-2">
                  <div class="grid gap-1.5">
                    <Label :for="`${uid}-default-db`">{{ s("defaultDatabase") }}</Label>
                    <select :id="`${uid}-default-db`" v-model="database" :class="selectClass" :disabled="!writable">
                      <option v-if="!database" value="">—</option>
                      <option v-for="db in databaseOptions" :key="db" :value="db">{{ db }}</option>
                    </select>
                  </div>
                  <div class="grid gap-1.5">
                    <Label :for="`${uid}-default-lang`">{{ s("defaultLanguage") }}</Label>
                    <select :id="`${uid}-default-lang`" v-model="language" :class="selectClass" :disabled="!writable">
                      <option v-if="!editing || !language" value="">{{ s("instanceDefault") }}</option>
                      <option v-for="value in languageOptions" :key="value" :value="value">{{ value }}</option>
                    </select>
                  </div>
                </div>
              </TabsContent>

              <TabsContent value="serverRoles" class="grid gap-3">
                <p class="text-xs text-muted-foreground">{{ s("serverRolesHint") }}</p>
                <div class="grid gap-1 rounded-md border p-2 sm:grid-cols-2">
                  <label v-for="member in members" :key="member.name" class="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 hover:bg-muted/60">
                    <input v-model="membership" :value="member.name" :disabled="!writable || !member.available" :class="checkClass" type="checkbox" />
                    <span class="break-all font-mono text-xs">{{ member.name }}</span>
                  </label>
                </div>
              </TabsContent>

              <TabsContent value="userMapping" class="grid gap-3">
                <p class="text-xs text-muted-foreground">{{ s("mappingHint") }}</p>
                <div class="grid gap-1.5">
                  <Label :for="`${uid}-mapping-db`">{{ s("database") }}</Label>
                  <select :id="`${uid}-mapping-db`" v-model="mappingDatabase" :class="selectClass">
                    <option value="">{{ s("chooseDatabase") }}</option>
                    <option v-for="db in mappingDatabaseOptions" :key="db.name" :value="db.name" :disabled="!db.accessible">{{ db.name }}{{ db.accessible ? "" : ` · ${s("inaccessible")}` }}</option>
                  </select>
                </div>
                <p v-if="mappingLoading" role="status" class="text-muted-foreground">{{ s("loading") }}</p>
                <div v-else-if="mappingError" role="alert" class="grid gap-2 text-destructive">
                  <p class="break-words">{{ mappingError }}</p>
                  <Button size="sm" variant="outline" class="justify-self-start" @click="loadMapping">{{ s("retry") }}</Button>
                </div>
                <template v-else-if="mapping">
                  <p v-if="!mapping.before.verified" class="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground" role="status">{{ s("mappingVisibility") }}</p>
                  <label v-else class="flex items-center gap-2 font-medium"><input v-model="mapping.mapped" type="checkbox" :disabled="!mappingEditable" :class="checkClass" />{{ s("mapped") }}</label>
                  <p v-if="!mapping.mapped && mapping.before.user" class="text-xs text-destructive" role="status">{{ s("mappingAction.drop", { user: mapping.before.user, database: mappingDatabase }) }}</p>
                  <template v-if="mapping.mapped">
                    <p v-if="!mappingEditable" class="text-xs text-muted-foreground">{{ s("mappingReadOnly") }}</p>
                    <div class="grid gap-3 sm:grid-cols-2">
                      <div class="grid gap-1.5">
                        <Label :for="`${uid}-db-user`">{{ s("databaseUser") }}</Label
                        ><Input :id="`${uid}-db-user`" v-model="mapping.user" :placeholder="name" :maxlength="128" :readonly="!!mapping.before.user || !mappingEditable" />
                      </div>
                      <div class="grid gap-1.5">
                        <Label :for="`${uid}-schema`">{{ s("defaultSchema") }}</Label
                        ><Input :id="`${uid}-schema`" v-model="mapping.schema" :placeholder="mapping.before.defaultSchema || 'dbo'" :maxlength="128" :readonly="!mappingEditable" />
                      </div>
                    </div>
                    <fieldset class="grid gap-1 rounded-md border px-2 pb-2 sm:grid-cols-2">
                      <legend class="px-1 text-xs font-medium">{{ s("databaseRoles") }}</legend>
                      <label v-for="role in mapping.before.roles" :key="role.name" class="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 hover:bg-muted/60">
                        <input v-model="mapping.roles" :value="role.name" :disabled="!mappingEditable || !role.editable" :class="checkClass" type="checkbox" />
                        <span class="break-all font-mono text-xs">{{ role.name }}</span>
                      </label>
                    </fieldset>
                  </template>
                </template>
                <p v-if="mappingChanges.invalid" class="text-xs text-destructive" role="alert">{{ s("invalidMapping") }}</p>
                <p v-if="mappingChanges.changes.length" class="text-xs text-muted-foreground">{{ s("pendingMappings", { count: mappingChanges.changes.length }) }}</p>
              </TabsContent>

              <TabsContent value="securables" class="grid gap-3">
                <p class="text-xs text-muted-foreground">{{ s("permissionsHint") }}</p>
                <div v-if="visibleExplicit.length" class="overflow-auto rounded-md border">
                  <table class="w-full text-left text-xs">
                    <thead class="bg-muted/40">
                      <tr>
                        <th scope="col" class="px-2 py-2 font-medium">{{ s("securables") }}</th>
                        <th scope="col" class="px-2 py-2 font-medium">{{ s("permission") }}</th>
                        <th scope="col" class="px-2 py-2 font-medium">{{ s("status") }}</th>
                        <th scope="col" class="px-2 py-2 font-medium">{{ s("grantor") }}</th>
                        <th v-if="writable" scope="col" class="sr-only">{{ s("operation") }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(item, index) in visibleExplicit" :key="index" class="border-t">
                        <td class="px-2 py-2">{{ permissionTargetLabel(item) }}{{ !item.targetName && item.targetId ? ` · #${item.targetId}` : "" }}</td>
                        <td class="px-2 py-2 font-mono">{{ item.permission }}</td>
                        <td class="px-2 py-2">{{ s(`action.${item.action}`) }}</td>
                        <td class="px-2 py-2">{{ item.grantor || "—" }}</td>
                        <td v-if="writable" class="px-2 py-1">
                          <Button v-if="canRevokePermission(item)" size="sm" variant="ghost" class="h-7 px-2" @click="queuePermission({ target: item.target, targetName: item.targetName, permission: item.permission, action: 'revoke', grantor: item.grantor })">{{ s("action.revoke") }}</Button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p v-else class="rounded-md border px-3 py-2 text-xs text-muted-foreground">{{ s("noPermissions") }}</p>
                <fieldset v-if="writable" class="grid min-w-0 gap-3 rounded-md border px-3 pb-3">
                  <legend class="px-1 text-xs font-medium">{{ s("changePermission") }}</legend>
                  <div class="grid gap-3 sm:grid-cols-2">
                    <label class="grid gap-1.5 text-xs"
                      >{{ s("securableType")
                      }}<select v-model="permissionTarget" :class="selectClass">
                        <option v-for="target in targets" :key="target" :value="target">{{ s(`target.${target}`) }}</option>
                      </select></label
                    >
                    <label v-if="permissionTarget !== 'server'" class="grid gap-1.5 text-xs"
                      >{{ s("securables")
                      }}<select v-model="targetName" :class="selectClass" :disabled="securableLoading || !!securableError">
                        <option value="">{{ s("chooseTarget") }}</option>
                        <option v-for="target in securableOptions.targets" :key="target" :value="target">{{ target }}</option>
                      </select></label
                    >
                    <label class="grid gap-1.5 text-xs"
                      >{{ s("permission")
                      }}<select v-model="permissionName" :class="selectClass" :disabled="securableLoading || !!securableError">
                        <option value="">{{ s("choosePermission") }}</option>
                        <option v-for="value in securableOptions.permissions" :key="value" :value="value">{{ value }}</option>
                      </select></label
                    >
                    <label class="grid gap-1.5 text-xs"
                      >{{ s("operation")
                      }}<select v-model="permissionAction" :class="selectClass">
                        <option v-for="action in ['grant', 'grantOption', 'deny', 'revoke']" :key="action" :value="action">{{ s(`action.${action}`) }}</option>
                      </select></label
                    >
                  </div>
                  <div v-if="securableError" class="grid gap-2 text-xs text-destructive" role="alert">
                    <p class="break-words">{{ securableError }}</p>
                    <Button size="sm" variant="outline" class="justify-self-start" @click="loadSecurableOptions">{{ s("retry") }}</Button>
                  </div>
                  <Button type="button" size="sm" variant="outline" class="justify-self-start" :disabled="!queuedPermission" @click="queuedPermission && queuePermission(queuedPermission)">{{ s("queuePermission") }}</Button>
                </fieldset>
                <section v-if="permissions.length" class="grid gap-1 text-xs" :aria-label="s('pendingPermissions')">
                  <h3 class="font-medium">{{ s("pendingPermissions") }}</h3>
                  <div v-for="item in permissions" :key="sqlServerPermissionKey(item)" class="flex items-center justify-between gap-2 rounded-md border px-2 py-1">
                    <span class="min-w-0 break-words">{{ s(`action.${item.action}`) }} · {{ permissionTargetLabel(item) }} · {{ item.permission }}</span>
                    <Button size="sm" variant="ghost" @click="permissions = permissions.filter((existing) => sqlServerPermissionKey(existing) !== sqlServerPermissionKey(item))">{{ s("undo") }}</Button>
                  </div>
                </section>
              </TabsContent>

              <TabsContent value="status" class="grid gap-4">
                <fieldset class="grid gap-2 rounded-md border px-3 pb-3">
                  <legend class="px-1 text-xs font-medium">{{ s("loginStatus") }}</legend>
                  <label class="flex items-center gap-2"><input v-model="enabled" type="checkbox" :class="checkClass" :disabled="!writable" />{{ s("enabled") }}</label>
                  <p class="text-xs text-muted-foreground">{{ s("statusHint") }}</p>
                  <p v-if="current?.type === 'S'" class="text-xs" :class="current.locked ? 'text-destructive' : 'text-muted-foreground'">{{ s(current.locked === null ? "lockUnknown" : current.locked ? "locked" : "notLocked") }}</p>
                </fieldset>
                <div class="grid gap-1.5">
                  <Label :for="`${uid}-connect`">CONNECT SQL</Label>
                  <p class="text-xs text-muted-foreground">{{ s("currentConnect", { state: s(`action.${connectBefore}`) }) }} {{ s("connectHint") }}</p>
                  <select :id="`${uid}-connect`" v-model="connect" :class="selectClass" :disabled="!canChangeConnect">
                    <option value="">{{ s("unchanged") }}</option>
                    <option value="grant" :disabled="connectBefore === 'grantOption'">{{ s("action.grant") }}</option>
                    <option value="deny">{{ s("action.deny") }}</option>
                    <option value="revoke" :disabled="connectBefore === 'none'">{{ s("action.revoke") }}</option>
                  </select>
                </div>
              </TabsContent>
            </Tabs>

            <div v-else class="grid gap-4">
              <div class="grid gap-1.5">
                <Label :for="`${uid}-name`">{{ s("roleName") }}</Label
                ><Input :id="`${uid}-name`" v-model="name" :readonly="editing || !writable" :maxlength="128" :aria-invalid="!!name && !validName" />
                <span v-if="editing" class="text-xs text-muted-foreground"
                  >{{ current?.fixed ? s("fixedRole") : s("customRole") }}<template v-if="current?.owner"> · {{ s("owner") }}: {{ current.owner }}</template></span
                >
              </div>
              <p v-if="current?.protected" class="text-xs text-muted-foreground">{{ s("publicRoleHint") }}</p>
              <fieldset v-else class="grid gap-1 rounded-md border px-2 pb-2 sm:grid-cols-2">
                <legend class="px-1 text-xs font-medium">{{ s("members") }}</legend>
                <p v-if="!members.length" class="px-2 py-1 text-xs text-muted-foreground sm:col-span-2">{{ s("noMembers") }}</p>
                <label v-for="member in members" :key="member.name" class="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 hover:bg-muted/60">
                  <input v-model="membership" :value="member.name" :disabled="!writable || !member.available" :class="checkClass" type="checkbox" />
                  <span class="break-all font-mono text-xs">{{ member.name }}</span>
                </label>
              </fieldset>
              <p class="text-xs text-muted-foreground">{{ s("membersHint") }}</p>
              <p v-if="writable && current && !current.fixed && originalMembership.length" class="text-xs text-muted-foreground">{{ s("dropRoleHint") }}</p>
            </div>
          </template>
        </template>
      </div>

      <DialogFooter class="m-0 flex-row flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
        <Button v-if="canDrop && !review && !unknownOutcome" type="button" size="sm" variant="destructive" class="mr-auto" :disabled="pending" @click="openReview(true)">{{ s(loginMode ? "deleteLogin" : "deleteRole") }}</Button>
        <Button type="button" size="sm" variant="outline" :disabled="pending" @click="review ? back() : close()">{{ review ? s("back") : s("close") }}</Button>
        <Button v-if="writable && !unknownOutcome" :id="`${uid}-review-button`" type="button" size="sm" :disabled="pending || (!review && !change)" @click="review ? apply() : openReview()">
          <Loader2 v-if="pending" aria-hidden="true" class="size-4 animate-spin" />{{ s(review ? "apply" : "review") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
