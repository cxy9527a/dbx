<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, Link2, Loader2, RefreshCw, Trash2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import type { SqlServerLinkedServerDetails, SqlServerLinkedServerLoginInput, SqlServerLinkedServerOptionInput, SqlServerLinkedServerRequest, SqlServerLinkedServerSource, SqlServerLinkedServerTest } from "@/lib/sqlserver/sqlServerLinkedServer";
import { compareLinkedServer, linkedServerIntent } from "@/lib/sqlserver/sqlServerLinkedServer";
import { sqlServerUsesLegacyCompatibility } from "@/lib/connection/sqlServerLegacyCompatibility";
import { useConnectionStore } from "@/stores/connectionStore";

type DetailTab = "general" | "security" | "options" | "providers";
const mappingModes = ["self", "none", "withoutSecurityContext", "remote"] as const;
type DefaultMapping = (typeof mappingModes)[number];

const { source } = defineProps<{ source: SqlServerLinkedServerSource }>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const { toast } = useToast();
const store = useConnectionStore();
const s = (key: string, params: Record<string, string | number> = {}) => t(`sqlServerLinkedServer.${key}`, params);

const creating = computed(() => !source.server);
const writable = computed(() => !!connection.value && !connection.value.read_only && !sqlServerUsesLegacyCompatibility(connection.value));
const connection = computed(() => store.getConfig(source.connectionId));

const details = ref<SqlServerLinkedServerDetails | null>(null);
const loading = ref(false);
const error = ref("");
const testing = ref(false);
const testResult = ref<SqlServerLinkedServerTest | null>(null);
const testError = ref("");
const pending = ref(false);
const applyError = ref("");
const confirmDrop = ref(false);
const script = ref("");
const scriptError = ref("");
const tab = ref<DetailTab>("general");
const providers = ref<string[]>([]);
const supportsTransactionPromotion = ref(false);
const providersNote = ref("");
const removedLogins = ref<number[]>([]);
const globalChange = ref<DefaultMapping | "">("");
const fullLoginVisibility = ref(false);
const canRecreate = computed(() => details.value?.status === "available" && details.value.name === source.server && !details.value.loginsReason && fullLoginVisibility.value);
const newMapping = reactive({ localLogin: "", usesSelf: false, remoteUser: "", remotePassword: "" });

const form = reactive({
  name: "",
  serverType: "sqlserver" as "sqlserver" | "other",
  product: "",
  provider: "",
  dataSource: "",
  location: "",
  providerString: "",
  catalog: "",
  defaultMapping: "self" as DefaultMapping,
  defaultRemoteUser: "",
  defaultRemotePassword: "",
  mappings: [] as { localLogin: string; remoteUser: string; remotePassword: string }[],
  remoteProcTransactionPromotion: "" as "" | "true" | "false",
  dataAccess: true,
  rpc: false,
  rpcOut: false,
  collationCompatible: false,
  usesRemoteCollation: false,
  collationName: "",
  connectTimeout: "0",
  queryTimeout: "0",
});
const optionsForm = reactive({
  remoteProcTransactionPromotion: false,
  dataAccess: false,
  rpc: false,
  rpcOut: false,
  collationCompatible: false,
  usesRemoteCollation: false,
  collationName: "",
  connectTimeout: "0",
  queryTimeout: "0",
});

const statusBanner = computed(() => {
  const current = details.value;
  if (!current || current.status === "available") return null;
  return { title: s(`status.${current.status}`), reason: current.reason ?? "" };
});
const tabs = computed<{ key: DetailTab; label: string }[]>(() => [
  { key: "general", label: s("tabs.general") },
  { key: "security", label: s("tabs.security") },
  { key: "options", label: s("tabs.options") },
  { key: "providers", label: s("tabs.providers") },
]);

function text(value: string | number | null | undefined): string {
  return value == null || value === "" ? "—" : String(value);
}

function syncOptionsForm(current: SqlServerLinkedServerDetails) {
  optionsForm.dataAccess = current.options.dataAccess;
  optionsForm.remoteProcTransactionPromotion = current.options.remoteProcTransactionPromotion === true;
  optionsForm.rpc = current.options.rpc;
  optionsForm.rpcOut = current.options.rpcOut;
  optionsForm.collationCompatible = current.options.collationCompatible;
  optionsForm.usesRemoteCollation = current.options.usesRemoteCollation;
  optionsForm.collationName = current.options.collationName ?? "";
  optionsForm.connectTimeout = String(current.options.connectTimeout ?? 0);
  optionsForm.queryTimeout = String(current.options.queryTimeout ?? 0);
}

function changedOptions(): SqlServerLinkedServerOptionInput[] {
  const current = details.value?.options;
  if (!current) return [];
  const changed: SqlServerLinkedServerOptionInput[] = [];
  const push = (name: SqlServerLinkedServerOptionInput["name"], before: string, after: string) => {
    if (before !== after) changed.push({ name, value: after });
  };
  push("dataAccess", String(current.dataAccess), String(optionsForm.dataAccess));
  if (typeof current.remoteProcTransactionPromotion === "boolean") {
    push("remoteProcTransactionPromotion", String(current.remoteProcTransactionPromotion), String(optionsForm.remoteProcTransactionPromotion));
  }
  push("rpc", String(current.rpc), String(optionsForm.rpc));
  push("rpcOut", String(current.rpcOut), String(optionsForm.rpcOut));
  push("collationCompatible", String(current.collationCompatible), String(optionsForm.collationCompatible));
  push("useRemoteCollation", String(current.usesRemoteCollation), String(optionsForm.usesRemoteCollation));
  push("collationName", current.collationName ?? "", optionsForm.collationName.trim());
  push("connectTimeout", String(current.connectTimeout ?? 0), String(optionsForm.connectTimeout).trim());
  push("queryTimeout", String(current.queryTimeout ?? 0), String(optionsForm.queryTimeout).trim());
  return changed;
}

async function probeTransactionPromotion() {
  try {
    const result = await api.executeQuery(connectionId, "master", "SELECT CASE WHEN EXISTS (SELECT 1 FROM sys.all_columns WHERE object_id = OBJECT_ID(N'sys.servers') AND name = N'is_remote_proc_transaction_promotion_enabled') THEN 1 ELSE 0 END AS supports_transaction_promotion");
    if (expired.value || result.execution_error || result.truncated || result.has_more) return;
    if (result.columns.length !== 1 || result.columns[0] !== "supports_transaction_promotion" || result.rows.length !== 1) return;
    const [row] = result.rows;
    supportsTransactionPromotion.value = Array.isArray(row) && row.length === 1 && (row[0] === 1 || row[0] === "1");
  } catch {
    // Catalog visibility is optional for the other create options.
  }
}

async function loadProviders() {
  providers.value = [];
  providersNote.value = "";
  try {
    const result = await api.executeQuery(connectionId, "master", "EXEC sys.sp_enum_oledb_providers;", undefined, undefined, { maxRows: 1000 });
    if (expired.value) return;
    if (result.error || result.execution_error || result.truncated || result.has_more) throw result.error || new Error(s("create.providersUnavailable"));
    const index = result.columns.findIndex((column) => column.toLowerCase() === "provider name");
    if (index < 0 || result.rows.some((row) => typeof row[index] !== "string" || !String(row[index]).trim())) throw new Error(s("create.providersUnavailable"));
    providers.value = result.rows.map((row) => String(row[index]).trim());
  } catch (cause) {
    if (!expired.value) providersNote.value = translateBackendError(t, cause);
  }
}

async function load() {
  if (expired.value || loading.value || recovery.value) return;
  if (creating.value) {
    loading.value = true;
    try {
      void probeTransactionPromotion();
      await loadProviders();
    } finally {
      loading.value = false;
    }
    return;
  }
  loading.value = true;
  error.value = "";
  script.value = scriptError.value = "";
  fullLoginVisibility.value = false;
  try {
    await store.ensureConnected(source.connectionId, { skipIfClosedByUser: true });
    if (expired.value) return;
    const result = await api.getSqlServerLinkedServerDetails(connectionId, server!);
    if (expired.value) return;
    if (result.status === "available" && !result.loginsReason) {
      try {
        const access = await api.executeQuery(connectionId, "master", "SELECT CASE WHEN IS_SRVROLEMEMBER('sysadmin') = 1 OR HAS_PERMS_BY_NAME(NULL, NULL, 'CONTROL SERVER') = 1 THEN 1 ELSE 0 END AS full_visibility");
        fullLoginVisibility.value = !access.execution_error && !access.truncated && !access.has_more && access.columns.length === 1 && access.columns[0]?.toLowerCase() === "full_visibility" && access.rows.length === 1 && String(access.rows[0][0]) === "1";
      } catch {
        // A filtered catalog can look identical to an empty one.
      }
    }
    if (expired.value) return;
    details.value = result;
    globalChange.value = "";
    form.defaultRemoteUser = form.defaultRemotePassword = "";
    syncOptionsForm(result);
    removedLogins.value = [];
  } catch (cause) {
    details.value = null;
    error.value = translateBackendError(t, cause);
  } finally {
    loading.value = false;
  }
}

function defaultLogin(mode: DefaultMapping): SqlServerLinkedServerLoginInput {
  return {
    localLogin: null,
    remove: mode === "none",
    usesSelf: mode === "none" || mode === "self",
    ...(mode === "withoutSecurityContext" && { withoutSecurityContext: true }),
    remoteUser: mode === "remote" ? form.defaultRemoteUser.trim() : null,
    remotePassword: mode === "remote" ? form.defaultRemotePassword : null,
  };
}

const validDefault = computed(() => (creating.value ? form.defaultMapping : globalChange.value) !== "remote" || Boolean(form.defaultRemoteUser.trim() && form.defaultRemotePassword));
const sourceErrorField = computed(() => {
  if (form.serverType !== "other") return null;
  const product = form.product.trim().toLowerCase();
  if (form.provider.trim()) return product.includes("sql server") ? "product" : null;
  const customProduct = product !== "" && product !== "sql server";
  const providerProperties = [form.dataSource, form.location, form.providerString, form.catalog];
  return customProduct || providerProperties.some((value) => value.trim()) ? "provider" : null;
});
const validCreate = computed(() => !sourceErrorField.value && validDefault.value && form.mappings.every((row) => row.localLogin.trim() && row.remoteUser.trim() && row.remotePassword));

function createLogins(): SqlServerLinkedServerLoginInput[] {
  const logins = [defaultLogin(form.defaultMapping)];
  for (const mapping of form.mappings) {
    logins.push({ localLogin: mapping.localLogin.trim(), remove: false, usesSelf: false, remoteUser: mapping.remoteUser.trim(), remotePassword: mapping.remotePassword });
  }
  return logins;
}

type CreateRequest = Extract<SqlServerLinkedServerRequest, { kind: "create" }>;

function createRequest(): CreateRequest {
  const isSqlServer = form.serverType === "sqlserver";
  return {
    kind: "create",
    name: form.name.trim(),
    product: isSqlServer ? "SQL Server" : form.product.trim() || null,
    provider: isSqlServer ? null : form.provider.trim() || null,
    dataSource: isSqlServer ? null : form.dataSource.trim() || null,
    location: isSqlServer ? null : form.location.trim() || null,
    providerString: !isSqlServer && form.providerString.trim() ? form.providerString : null,
    catalog: isSqlServer ? null : form.catalog.trim() || null,
    logins: createLogins(),
    options: [
      { name: "dataAccess", value: String(form.dataAccess) },
      { name: "rpc", value: String(form.rpc) },
      ...(supportsTransactionPromotion.value && form.remoteProcTransactionPromotion ? [{ name: "remoteProcTransactionPromotion" as const, value: form.remoteProcTransactionPromotion }] : []),
      { name: "rpcOut", value: String(form.rpcOut) },
      { name: "collationCompatible", value: String(form.collationCompatible) },
      { name: "useRemoteCollation", value: String(form.usesRemoteCollation) },
      ...(form.collationName.trim() ? [{ name: "collationName" as const, value: form.collationName.trim() }] : []),
      ...(String(form.connectTimeout).trim() !== "0" ? [{ name: "connectTimeout" as const, value: String(form.connectTimeout).trim() }] : []),
      ...(String(form.queryTimeout).trim() !== "0" ? [{ name: "queryTimeout" as const, value: String(form.queryTimeout).trim() }] : []),
    ],
  };
}

/** Rebuilds the create script of an existing server so the preview matches what dbx would run. */
function recreateRequest(current: SqlServerLinkedServerDetails): CreateRequest {
  const logins = new Map<string | null, SqlServerLinkedServerLoginInput>();
  // sp_addlinkedserver creates an implicit global self mapping.
  logins.set(null, defaultLogin("none"));
  for (const row of current.logins) {
    const mode = row.usesSelfCredential ? "self" : row.remoteName === null ? "withoutSecurityContext" : "remote";
    logins.set(row.localLogin, { ...defaultLogin(mode), localLogin: row.localLogin, remoteUser: mode === "remote" ? row.remoteName : null, remotePassword: mode === "remote" ? "********" : null });
  }
  for (const change of loginChanges.value) {
    if (change.remove && change.localLogin !== null) logins.delete(change.localLogin);
    else logins.set(change.localLogin, change);
  }
  let { product, provider, dataSource } = current;
  if (product?.toLowerCase() === "sql server") {
    // sys.servers reports the resolved provider and network name for the SQL Server preset.
    const defaultProvider = provider == null || ["SQLNCLI", "MSOLEDBSQL"].includes(provider.toUpperCase());
    if (defaultProvider && dataSource === current.name && current.location == null && current.providerString == null && current.catalog == null) {
      provider = null;
      dataSource = null;
    } else if (provider != null) {
      product = null;
    }
  }
  return {
    kind: "create",
    name: current.name,
    product,
    provider,
    dataSource,
    location: current.location,
    providerString: current.providerString,
    catalog: current.catalog,
    logins: [...logins.values()],
    options: [
      { name: "dataAccess", value: String(optionsForm.dataAccess) },
      { name: "rpc", value: String(optionsForm.rpc) },
      ...(typeof current.options.remoteProcTransactionPromotion === "boolean" ? [{ name: "remoteProcTransactionPromotion" as const, value: String(optionsForm.remoteProcTransactionPromotion) }] : []),
      { name: "rpcOut", value: String(optionsForm.rpcOut) },
      { name: "collationCompatible", value: String(optionsForm.collationCompatible) },
      { name: "useRemoteCollation", value: String(optionsForm.usesRemoteCollation) },
      ...(optionsForm.collationName.trim() ? [{ name: "collationName" as const, value: optionsForm.collationName.trim() }] : []),
      { name: "connectTimeout", value: String(optionsForm.connectTimeout).trim() },
      { name: "queryTimeout", value: String(optionsForm.queryTimeout).trim() },
    ],
  };
}

function outcomeMessage(outcome: { status: string; reason?: string; code?: number; message?: string | null }): string {
  if (outcome.status === "rejected") return outcome.reason ?? "";
  if (outcome.status === "serverError") return [String(outcome.code), outcome.message].filter(Boolean).join(" · ");
  if (outcome.status === "encryptionRequired") return s("outcome.encryptionRequired");
  return s("outcome.unknown");
}

// A dialog owns one target for its lifetime. Never rebind an existing draft or readback.
const { connectionId, server } = source;
const expired = ref(false);
watch(
  () => [source.connectionId, source.server],
  () => {
    expired.value = true;
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  expired.value = true;
});
const recovery = ref<ReturnType<typeof linkedServerIntent> | null>(null);
const comparison = ref<ReturnType<typeof compareLinkedServer> | null>(null);
const completed = ref<number | null>(null);
const blocked = computed(() => expired.value || !writable.value || !!recovery.value || pending.value || loading.value || testing.value || (!creating.value && (details.value?.status !== "available" || details.value.name !== server)));
const verdict = (value?: boolean | null) => s(`recovery.${value == null ? "uncertain" : value ? "match" : "different"}`);

async function readBack() {
  const intent = recovery.value;
  if (!intent || expired.value || loading.value) return;
  loading.value = true;
  comparison.value = compareLinkedServer(intent, null);
  try {
    const current = await api.getSqlServerLinkedServerDetails(connectionId, intent.name);
    if (!expired.value) comparison.value = compareLinkedServer(intent, current);
  } catch {
    // Keep the original write error and the unconfirmed comparison.
  } finally {
    loading.value = false;
  }
}

async function apply(request: SqlServerLinkedServerRequest, successKey: string, closeAfter: boolean) {
  if (blocked.value || (request.kind === "create" && !validCreate.value)) return;
  pending.value = true;
  applyError.value = "";
  const carriesCredentials = ("providerString" in request && request.providerString != null) || ("logins" in request && request.logins.some((login) => login.remotePassword != null));
  try {
    let rejection = "";
    let outcome;
    try {
      outcome = await api.applySqlServerLinkedServer(connectionId, request);
    } catch (cause) {
      if (!carriesCredentials) rejection = translateBackendError(t, cause);
      outcome = { status: "unknown" } as const;
    }
    if (expired.value) return;
    if (outcome.status !== "applied") {
      const status = carriesCredentials && outcome.status === "serverError" ? { ...outcome, message: null } : outcome;
      applyError.value = [outcomeMessage(status), rejection].filter(Boolean).join(" ");
      if (outcome.status === "serverError" || outcome.status === "unknown") {
        recovery.value = linkedServerIntent(request);
        completed.value = outcome.status === "serverError" ? (outcome.completedOperations ?? null) : null;
        form.providerString = form.defaultRemotePassword = newMapping.remotePassword = "";
        form.mappings.forEach((mapping) => {
          mapping.remotePassword = "";
        });
        await readBack();
        if (!expired.value) await store.loadSqlServerLinkedServers(connectionId, { force: true });
      }
      return;
    }
    toast(s(successKey), 2500);
    if (closeAfter) emit("close");
    else if (!expired.value) await load();
    await store.loadSqlServerLinkedServers(connectionId, { force: true });
  } catch (cause) {
    if (!applyError.value) applyError.value = translateBackendError(t, cause);
  } finally {
    pending.value = false;
    confirmDrop.value = false;
  }
}

const hasLocalDraft = computed(() => Boolean(newMapping.localLogin.trim() || newMapping.remoteUser || newMapping.remotePassword || newMapping.usesSelf));
const validChanges = computed(() => validDefault.value && (!hasLocalDraft.value || Boolean(newMapping.localLogin.trim() && (newMapping.usesSelf || (newMapping.remoteUser.trim() && newMapping.remotePassword)))));
const loginChanges = computed(() => {
  const logins: SqlServerLinkedServerLoginInput[] = (details.value?.logins ?? [])
    .map((login, index) => ({ login, index }))
    .filter(({ login, index }) => removedLogins.value.includes(index) && !(login.localLogin === null && globalChange.value))
    .map(({ login }) => ({ localLogin: login.localLogin, remove: true, usesSelf: true, remoteUser: null, remotePassword: null }));
  if (globalChange.value) logins.push(defaultLogin(globalChange.value));
  if (newMapping.localLogin.trim()) {
    logins.push({
      localLogin: newMapping.localLogin.trim() || null,
      remove: false,
      usesSelf: newMapping.usesSelf,
      remoteUser: newMapping.usesSelf ? null : newMapping.remoteUser.trim(),
      remotePassword: newMapping.usesSelf ? null : newMapping.remotePassword,
    });
  }
  return logins;
});

function saveLogins() {
  if (!source.server || blocked.value || !canRecreate.value || !validChanges.value || !loginChanges.value.length) return;
  const logins = loginChanges.value;
  newMapping.localLogin = "";
  newMapping.remoteUser = "";
  newMapping.remotePassword = "";
  newMapping.usesSelf = false;
  void apply({ kind: "saveLogins", name: source.server, logins }, "mapping.saved", false);
}

function saveOptions() {
  if (!source.server) return;
  const options = changedOptions();
  if (!options.length) return;
  void apply({ kind: "saveOptions", name: source.server, options }, "saveOptions.saved", false);
}

function dropServer() {
  if (!source.server) return;
  if (!confirmDrop.value) {
    confirmDrop.value = true;
    return;
  }
  void apply({ kind: "drop", name: source.server }, "create.dropped", true);
}

const previewEnabled = computed(() => !expired.value && !recovery.value && !loading.value && !pending.value && (creating.value ? validCreate.value : canRecreate.value && validChanges.value));
let previewVersion = 0;
watch(
  [form, optionsForm, loginChanges, details, previewEnabled],
  () => {
    previewVersion++;
    script.value = scriptError.value = "";
  },
  { deep: true, flush: "sync" },
);

async function showScript() {
  if (!previewEnabled.value) return;
  const version = ++previewVersion;
  scriptError.value = "";
  const request = creating.value ? createRequest() : details.value ? recreateRequest(details.value) : null;
  if (!request) return;
  try {
    const preview = await api.previewSqlServerLinkedServerScript({
      ...request,
      ...(request.providerString && { providerString: "********" }),
      logins: request.logins.map((login) => (login.remotePassword == null ? login : { ...login, remotePassword: "********" })),
    });
    if (version === previewVersion) script.value = preview;
  } catch (cause) {
    if (version !== previewVersion) return;
    script.value = "";
    scriptError.value = translateBackendError(t, cause);
  }
}

async function copyScript() {
  if (!script.value) return;
  await navigator.clipboard.writeText(script.value);
  toast(s("script.copied"), 1500);
}

async function runTest() {
  if (!source.server) return;
  testing.value = true;
  testResult.value = null;
  testError.value = "";
  try {
    testResult.value = await api.testSqlServerLinkedServer(source.connectionId, source.server);
  } catch (cause) {
    testError.value = translateBackendError(t, cause);
  } finally {
    testing.value = false;
  }
}

function toggleRemoved(index: number) {
  removedLogins.value = removedLogins.value.includes(index) ? removedLogins.value.filter((value) => value !== index) : [...removedLogins.value, index];
}

watch(
  () => form.serverType,
  (type) => {
    if (type === "sqlserver") form.product = "SQL Server";
    else if (form.product === "SQL Server") form.product = "";
  },
);

onMounted(load);
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && emit('close')">
    <DialogContent class="grid-rows-[auto_minmax(0,1fr)_auto] gap-0 p-0 sm:max-w-3xl">
      <DialogHeader class="gap-1 border-b px-5 py-4 pr-12 text-left">
        <DialogTitle class="flex min-w-0 items-center gap-2">
          <Link2 class="h-4 w-4 shrink-0 text-muted-foreground" />
          <span class="truncate">{{ creating ? s("create.title") : s("title", { name: source.server ?? "" }) }}</span>
        </DialogTitle>
        <DialogDescription class="truncate">{{ s("description", { connection: connection?.name ?? source.connectionId }) }}</DialogDescription>
      </DialogHeader>

      <div class="min-h-0 space-y-3 overflow-auto px-5 py-4 text-xs">
        <div v-if="loading" class="flex items-center gap-2 text-muted-foreground" role="status">
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
          {{ s("loading") }}
        </div>
        <div v-else-if="error" role="alert" class="flex items-start gap-2 text-destructive">
          <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span class="break-words">{{ error }}</span>
        </div>

        <p v-if="expired" role="alert">{{ s("recovery.reopen") }}</p>
        <section v-else-if="recovery" class="space-y-2" aria-live="polite">
          <h3 class="text-sm font-semibold">{{ s("recovery.title", { name: recovery.name }) }}</h3>
          <p>{{ completed == null ? s("recovery.noCount") : s("recovery.count", { count: completed }) }}</p>
          <p v-if="!loading && !comparison?.visible">{{ s("recovery.notVisible") }}</p>
          <ol class="list-decimal space-y-1 ps-5">
            <li v-if="recovery.kind === 'create'">
              {{ s("general.name") }}: {{ recovery.name }} — {{ verdict(comparison?.visible || null) }}
              <ul class="ps-4">
                <li v-for="(field, i) in recovery.fields" :key="field.key">{{ s(`general.${field.key}`) }}: {{ field.value }} — {{ verdict(comparison?.fields[i]) }}</li>
              </ul>
            </li>
            <li v-if="recovery.kind === 'drop'">{{ s("create.drop") }}: {{ recovery.name }} — {{ verdict(comparison?.visible ? false : null) }}</li>
            <li v-for="(login, i) in recovery.logins" :key="`login-${i}`">
              {{ login.localLogin || s("security.allLogins") }} → {{ login.remove ? s("mapping.remove") : login.usesSelf ? s("security.self") : login.withoutSecurityContext ? s("security.noAccount") : login.remoteUser }} — {{ verdict(comparison?.logins[i]) }}
            </li>
            <li v-for="(option, i) in recovery.options" :key="option.name">{{ s(`options.${option.name}`) }}: {{ option.value || "—" }} — {{ verdict(comparison?.options[i]) }}</li>
          </ol>
          <p>{{ s("recovery.secrets") }}</p>
          <p>{{ s("recovery.reopen") }}</p>
          <Button size="sm" variant="outline" :disabled="loading || pending" @click="readBack">{{ s("recovery.check") }}</Button>
        </section>
        <template v-else-if="creating">
          <section class="space-y-2">
            <div class="grid gap-2 sm:grid-cols-2">
              <div class="grid gap-1">
                <Label for="dbx-linked-name">{{ s("general.name") }}</Label>
                <Input id="dbx-linked-name" v-model="form.name" class="h-8 text-xs" maxlength="128" />
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-type">{{ s("create.serverType") }}</Label>
                <select id="dbx-linked-type" v-model="form.serverType" class="h-8 rounded-md border bg-background px-2 text-xs">
                  <option value="sqlserver">{{ s("create.sqlServer") }}</option>
                  <option value="other">{{ s("create.other") }}</option>
                </select>
              </div>
            </div>
            <p v-if="form.serverType === 'sqlserver'" class="text-muted-foreground">{{ s("create.nameHint") }}</p>
            <div v-else class="grid gap-2 sm:grid-cols-2">
              <div class="grid gap-1">
                <Label for="dbx-linked-provider">{{ s("general.provider") }}</Label>
                <Input id="dbx-linked-provider" v-model="form.provider" class="h-8 text-xs" list="dbx-linked-providers" maxlength="128" :aria-invalid="sourceErrorField === 'provider' || undefined" :aria-describedby="sourceErrorField === 'provider' ? 'dbx-linked-provider-error' : undefined" />
                <p v-if="sourceErrorField === 'provider'" id="dbx-linked-provider-error" role="alert" class="text-destructive">{{ s("create.providerRequired") }}</p>
                <datalist id="dbx-linked-providers">
                  <option v-for="provider in providers" :key="provider" :value="provider" />
                </datalist>
                <p v-if="providersNote" class="text-[11px] text-muted-foreground">{{ s("create.providersUnavailable") }}</p>
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-product">{{ s("general.product") }}</Label>
                <Input id="dbx-linked-product" v-model="form.product" class="h-8 text-xs" maxlength="128" :aria-invalid="sourceErrorField === 'product' || undefined" :aria-describedby="sourceErrorField === 'product' ? 'dbx-linked-product-error' : undefined" />
                <p v-if="sourceErrorField === 'product'" id="dbx-linked-product-error" role="alert" class="text-destructive">{{ s("create.reservedProduct") }}</p>
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-datasource">{{ s("general.dataSource") }}</Label>
                <Input id="dbx-linked-datasource" v-model="form.dataSource" class="h-8 text-xs" maxlength="4000" />
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-catalog">{{ s("general.catalog") }}</Label>
                <Input id="dbx-linked-catalog" v-model="form.catalog" class="h-8 text-xs" maxlength="128" />
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-location">{{ s("general.location") }}</Label>
                <Input id="dbx-linked-location" v-model="form.location" class="h-8 text-xs" maxlength="4000" />
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-provstr">{{ s("general.providerString") }}</Label>
                <Input id="dbx-linked-provstr" v-model="form.providerString" class="h-8 text-xs" maxlength="4000" />
              </div>
            </div>
          </section>

          <section class="space-y-2">
            <h3 class="text-sm font-semibold">{{ s("tabs.security") }}</h3>
            <div class="grid gap-1">
              <Label for="dbx-linked-default">{{ s("mapping.default") }}</Label>
              <select id="dbx-linked-default" v-model="form.defaultMapping" class="h-8 rounded-md border bg-background px-2 text-xs">
                <option v-for="mode in mappingModes" :key="mode" :value="mode">{{ s(`mapping.${mode}`) }}</option>
              </select>
            </div>
            <div v-if="form.defaultMapping === 'remote'" class="grid gap-2 sm:grid-cols-2">
              <div class="grid gap-1">
                <Label for="dbx-linked-remote-user">{{ s("mapping.remoteLogin") }}</Label>
                <Input id="dbx-linked-remote-user" v-model="form.defaultRemoteUser" class="h-8 text-xs" maxlength="128" />
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-remote-password">{{ s("mapping.remotePassword") }}</Label>
                <Input id="dbx-linked-remote-password" v-model="form.defaultRemotePassword" type="password" class="h-8 text-xs" maxlength="128" />
              </div>
            </div>
            <div v-for="(mapping, index) in form.mappings" :key="index" class="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
              <Input v-model="mapping.localLogin" class="h-8 text-xs" :placeholder="s('mapping.localLogin')" maxlength="128" />
              <Input v-model="mapping.remoteUser" class="h-8 text-xs" :placeholder="s('mapping.remoteLogin')" maxlength="128" />
              <Input v-model="mapping.remotePassword" type="password" class="h-8 text-xs" :placeholder="s('mapping.remotePassword')" maxlength="128" />
              <Button size="icon" variant="ghost" :aria-label="s('mapping.remove')" @click="form.mappings.splice(index, 1)"><Trash2 class="h-3.5 w-3.5" /></Button>
            </div>
            <Button size="sm" variant="outline" @click="form.mappings.push({ localLogin: '', remoteUser: '', remotePassword: '' })">{{ s("mapping.add") }}</Button>
          </section>

          <section class="space-y-2">
            <h3 class="text-sm font-semibold">{{ s("tabs.options") }}</h3>
            <div class="grid gap-2 sm:grid-cols-2">
              <div v-for="key in ['dataAccess', 'rpc', 'rpcOut', 'collationCompatible', 'usesRemoteCollation'] as const" :key="key" class="flex items-center gap-2">
                <Switch :id="`dbx-linked-option-${key}`" v-model="form[key]" />
                <Label :for="`dbx-linked-option-${key}`">{{ s(`options.${key}`) }}</Label>
              </div>
              <div v-if="supportsTransactionPromotion && !expired" class="grid gap-1">
                <Label for="dbx-linked-promotion">{{ s("options.remoteProcTransactionPromotion") }}</Label>
                <select id="dbx-linked-promotion" v-model="form.remoteProcTransactionPromotion" :disabled="blocked" class="h-8 rounded-md border bg-background px-2 text-xs">
                  <option value="">{{ s("options.serverDefault") }}</option>
                  <option value="true">{{ s("options.enabled") }}</option>
                  <option value="false">{{ s("options.disabled") }}</option>
                </select>
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-collation">{{ s("options.collationName") }}</Label>
                <Input id="dbx-linked-collation" v-model="form.collationName" class="h-8 text-xs" maxlength="128" />
              </div>
              <div class="grid grid-cols-2 gap-2">
                <div class="grid gap-1">
                  <Label for="dbx-linked-connect-timeout">{{ s("options.connectTimeout") }}</Label>
                  <Input id="dbx-linked-connect-timeout" v-model="form.connectTimeout" type="number" min="0" class="h-8 text-xs" />
                </div>
                <div class="grid gap-1">
                  <Label for="dbx-linked-query-timeout">{{ s("options.queryTimeout") }}</Label>
                  <Input id="dbx-linked-query-timeout" v-model="form.queryTimeout" type="number" min="0" class="h-8 text-xs" />
                </div>
              </div>
            </div>
          </section>
        </template>

        <template v-else-if="details">
          <div v-if="statusBanner" role="status" class="flex items-start gap-2 rounded-md border bg-muted/40 p-3">
            <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <div class="min-w-0">
              <p class="font-medium">{{ statusBanner.title }}</p>
              <p v-if="statusBanner.reason" class="break-words text-muted-foreground">{{ statusBanner.reason }}</p>
            </div>
          </div>

          <div class="flex gap-1" role="tablist">
            <Button v-for="entry in tabs" :key="entry.key" size="sm" role="tab" :variant="tab === entry.key ? 'default' : 'ghost'" :aria-selected="tab === entry.key" @click="tab = entry.key">
              {{ entry.label }}
            </Button>
          </div>

          <template v-if="tab === 'general'">
            <dl class="grid grid-cols-[minmax(120px,auto)_1fr] gap-x-4 gap-y-2">
              <dt class="text-muted-foreground">{{ s("general.name") }}</dt>
              <dd class="break-all font-medium">{{ details.name }}</dd>
              <dt class="text-muted-foreground">{{ s("general.product") }}</dt>
              <dd class="break-all">{{ text(details.product) }}</dd>
              <dt class="text-muted-foreground">{{ s("general.provider") }}</dt>
              <dd class="break-all">{{ text(details.provider) }}</dd>
              <dt class="text-muted-foreground">{{ s("general.dataSource") }}</dt>
              <dd class="break-all">{{ text(details.dataSource) }}</dd>
              <dt class="text-muted-foreground">{{ s("general.location") }}</dt>
              <dd class="break-all">{{ text(details.location) }}</dd>
              <dt class="text-muted-foreground">{{ s("general.providerString") }}</dt>
              <dd class="break-all font-mono">{{ text(details.providerString ? "********" : null) }}</dd>
              <dt class="text-muted-foreground">{{ s("general.catalog") }}</dt>
              <dd class="break-all">{{ text(details.catalog) }}</dd>
              <dt class="text-muted-foreground">{{ s("general.modifyDate") }}</dt>
              <dd>{{ text(details.modifyDate) }}</dd>
            </dl>
            <p class="mt-3 text-muted-foreground">{{ s("create.generalReadOnly") }}</p>
          </template>

          <div v-else-if="tab === 'security'">
            <p v-if="details.loginsReason" role="alert" class="text-destructive">{{ s("security.unavailable", { reason: details.loginsReason }) }}</p>
            <template v-else>
              <table v-if="details.logins.length" class="w-full border-collapse">
                <thead class="text-muted-foreground">
                  <tr>
                    <th class="px-2 py-1.5 text-start font-medium">{{ s("security.localLogin") }}</th>
                    <th class="px-2 py-1.5 text-start font-medium">{{ s("security.context") }}</th>
                    <th v-if="writable && canRecreate" class="px-2 py-1.5" />
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(login, index) in details.logins" :key="index" class="border-t" :class="{ 'opacity-50 line-through': removedLogins.includes(index) }">
                    <td class="px-2 py-1.5 break-all">{{ login.localLogin || s("security.allLogins") }}</td>
                    <td class="px-2 py-1.5 break-all">
                      <template v-if="login.usesSelfCredential">{{ s("security.self") }}</template>
                      <template v-else-if="login.remoteName === null">{{ s("security.noAccount") }}</template>
                      <template v-else>{{ s("security.remoteUser") }}: {{ text(login.remoteName) }}</template>
                    </td>
                    <td v-if="writable && canRecreate" class="px-2 py-1.5 text-end">
                      <Button size="sm" variant="ghost" @click="toggleRemoved(index)">{{ s(removedLogins.includes(index) ? "mapping.keep" : "mapping.remove") }}</Button>
                    </td>
                  </tr>
                </tbody>
              </table>
              <p v-else class="text-muted-foreground">{{ s("security.none") }}</p>
              <p class="mt-3 text-muted-foreground">{{ s("security.passwordNote") }}</p>

              <div v-if="writable && canRecreate" class="mt-3 space-y-2 rounded-md border p-3">
                <Label for="dbx-linked-global-change">{{ s("mapping.default") }}</Label>
                <select id="dbx-linked-global-change" v-model="globalChange" class="h-8 rounded-md border bg-background px-2 text-xs">
                  <option value="">{{ s("mapping.unchanged") }}</option>
                  <option v-for="mode in mappingModes" :key="mode" :value="mode">{{ s(`mapping.${mode}`) }}</option>
                </select>
                <div v-if="globalChange === 'remote'" class="grid gap-2 sm:grid-cols-2">
                  <Input id="dbx-linked-remote-user" v-model="form.defaultRemoteUser" :aria-label="s('mapping.remoteLogin')" :placeholder="s('mapping.remoteLogin')" maxlength="128" />
                  <Input id="dbx-linked-remote-password" v-model="form.defaultRemotePassword" type="password" :aria-label="s('mapping.remotePassword')" :placeholder="s('mapping.remotePassword')" maxlength="128" />
                </div>
                <div class="grid gap-2 sm:grid-cols-3">
                  <Input v-model="newMapping.localLogin" class="h-8 text-xs" :placeholder="s('mapping.localLogin')" maxlength="128" />
                  <Input v-model="newMapping.remoteUser" class="h-8 text-xs" :placeholder="s('mapping.remoteLogin')" maxlength="128" :disabled="newMapping.usesSelf" />
                  <Input v-model="newMapping.remotePassword" type="password" class="h-8 text-xs" :placeholder="s('mapping.remotePassword')" maxlength="128" :disabled="newMapping.usesSelf" />
                </div>
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <Switch id="dbx-linked-new-self" v-model="newMapping.usesSelf" />
                    <Label for="dbx-linked-new-self">{{ s("mapping.self") }}</Label>
                  </div>
                  <Button size="sm" :disabled="blocked || !validChanges || !loginChanges.length" @click="saveLogins">{{ s("mapping.save") }}</Button>
                </div>
              </div>
            </template>
          </div>

          <div v-else-if="tab === 'options'">
            <div class="grid gap-2 sm:grid-cols-2">
              <div v-for="key in ['dataAccess', 'rpc', 'rpcOut', 'collationCompatible', 'usesRemoteCollation'] as const" :key="key" class="flex items-center gap-2">
                <Switch :id="`dbx-linked-existing-${key}`" v-model="optionsForm[key]" :disabled="!writable" />
                <Label :for="`dbx-linked-existing-${key}`">{{ s(`options.${key}`) }}</Label>
              </div>
              <div v-if="!expired && typeof details.options.remoteProcTransactionPromotion === 'boolean'" class="flex items-center gap-2">
                <Switch id="dbx-linked-existing-promotion" v-model="optionsForm.remoteProcTransactionPromotion" :disabled="blocked" />
                <Label for="dbx-linked-existing-promotion">{{ s("options.remoteProcTransactionPromotion") }}</Label>
              </div>
              <div class="grid gap-1">
                <Label for="dbx-linked-existing-collation">{{ s("options.collationName") }}</Label>
                <Input id="dbx-linked-existing-collation" v-model="optionsForm.collationName" class="h-8 text-xs" maxlength="128" :disabled="!writable" />
              </div>
              <div class="grid grid-cols-2 gap-2">
                <div class="grid gap-1">
                  <Label for="dbx-linked-existing-connect">{{ s("options.connectTimeout") }}</Label>
                  <Input id="dbx-linked-existing-connect" v-model="optionsForm.connectTimeout" type="number" min="0" class="h-8 text-xs" :disabled="!writable" />
                </div>
                <div class="grid gap-1">
                  <Label for="dbx-linked-existing-query">{{ s("options.queryTimeout") }}</Label>
                  <Input id="dbx-linked-existing-query" v-model="optionsForm.queryTimeout" type="number" min="0" class="h-8 text-xs" :disabled="!writable" />
                </div>
              </div>
            </div>
            <div v-if="writable" class="mt-3 flex justify-end">
              <Button size="sm" :disabled="blocked || !changedOptions().length" @click="saveOptions">{{ s("saveOptions.save") }}</Button>
            </div>
          </div>

          <div v-else>
            <p v-if="details.providersReason" class="text-muted-foreground">{{ s("providers.unavailable", { reason: details.providersReason }) }}</p>
            <table v-else-if="details.providers.length" class="w-full border-collapse">
              <thead class="text-muted-foreground">
                <tr>
                  <th class="px-2 py-1.5 text-start font-medium">{{ s("providers.name") }}</th>
                  <th class="px-2 py-1.5 text-start font-medium">{{ s("providers.parseName") }}</th>
                  <th class="px-2 py-1.5 text-start font-medium">{{ s("providers.description") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="provider in details.providers" :key="provider.name" class="border-t align-top">
                  <td class="px-2 py-1.5 break-all font-medium">{{ provider.name }}</td>
                  <td class="px-2 py-1.5 break-all">{{ text(provider.parseName) }}</td>
                  <td class="px-2 py-1.5 break-words">{{ text(provider.description) }}</td>
                </tr>
              </tbody>
            </table>
            <p v-else class="text-muted-foreground">{{ s("providers.none") }}</p>
          </div>
        </template>

        <div v-if="!expired && !recovery && (script || scriptError)" class="space-y-1">
          <p class="font-medium">{{ s("script.title") }}</p>
          <p v-if="scriptError" role="alert" class="break-words text-destructive">{{ scriptError }}</p>
          <pre v-else class="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-[11px]">{{ script }}</pre>
        </div>
        <p v-if="applyError" role="alert" class="break-words text-destructive">{{ applyError }}</p>
      </div>

      <DialogFooter class="m-0 flex-row flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
        <p v-if="testError" role="alert" class="me-auto break-words text-xs text-destructive">{{ testError }}</p>
        <p v-else-if="testResult" role="status" class="me-auto break-words text-xs" :class="testResult.status === 'available' ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'">
          {{ testResult.status === "available" ? s("testSucceeded") : s("testFailed") }}
          <span v-if="testResult.message" class="block text-muted-foreground">{{ testResult.message }}</span>
        </p>
        <template v-if="!expired && !recovery">
          <p v-if="!creating && !loading && !canRecreate" class="text-xs text-muted-foreground">{{ s("security.partial") }}</p>
          <Button size="sm" variant="outline" :disabled="!previewEnabled" @click="showScript">{{ s("script.show") }}</Button>
          <Button v-if="script" size="sm" variant="outline" @click="copyScript">{{ s("script.copy") }}</Button>
          <Button v-if="!creating" size="sm" variant="outline" :disabled="loading || pending || testing" @click="load">
            <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': loading }" />
            {{ s("refresh") }}
          </Button>
          <Button v-if="!creating" size="sm" variant="outline" :disabled="testing || loading || pending" @click="runTest">
            <Loader2 v-if="testing" class="h-3.5 w-3.5 animate-spin" />
            {{ testing ? s("testing") : s("test") }}
          </Button>
          <Button v-if="creating" size="sm" :disabled="blocked || !form.name.trim() || !validCreate" @click="apply(createRequest(), 'create.created', true)">
            <Loader2 v-if="pending" class="h-3.5 w-3.5 animate-spin" />
            {{ pending ? s("create.creating") : s("create.submit") }}
          </Button>
          <Button v-if="!creating && writable" size="sm" :variant="confirmDrop ? 'destructive' : 'outline'" :disabled="blocked" @click="dropServer">
            <Trash2 class="h-3.5 w-3.5" />
            {{ s(confirmDrop ? "create.confirmDrop" : "create.drop") }}
          </Button>
        </template>
        <Button size="sm" variant="outline" @click="emit('close')">{{ s("close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
