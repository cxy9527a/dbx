<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { executeQuery } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { databasePermissionNames, prepareDatabasePermission, readDatabasePermissions, readEffectiveDatabasePermissions, type DbExplicitPermission, type DbPermissionAction, type DbPermissionTarget } from "@/lib/database/sqlServerDatabasePermissions";
import { quoteSqlServerIdentifier } from "@/lib/database/sqlServerLinkedServers";
import { useConnectionStore } from "@/stores/connectionStore";
import type { QueryResult } from "@/types/database";

interface Selection {
  connectionId: string;
  database: string;
  kind: "user" | "role";
  principal: string;
}
interface Source extends Selection {
  stamp: string;
}
type Snapshot = Awaited<ReturnType<typeof readDatabasePermissions>>;
interface Change {
  target: DbPermissionTarget;
  permission: string;
  action: DbPermissionAction;
  grantor?: string;
}
interface Review {
  source: Source;
  snapshot: Snapshot;
  change: Change;
  sql: string;
}

const props = defineProps<Selection>();
const { t } = useI18n();
const s = (key: string, params: Record<string, string> = {}) => t(`sqlServerDatabasePermissions.${key}`, params);
const store = useConnectionStore();
const uid = useId();
const scopes = ["database", "schema", "object", "column"] as const;
const actions: DbPermissionAction[] = ["grant", "deny", "grantOption", "revoke"];
const stateAction = { G: "grant", W: "grantOption", D: "deny", R: "revoke" } as const;
const selectClass = "h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";
const source = shallowRef<Source>();
const snapshot = shallowRef<Snapshot>();
const review = shallowRef<Review>();
const reading = ref(false);
const preparing = ref(false);
const submitting = shallowRef<Review>();
const checking = ref(false);
const effective = shallowRef<string[]>();
const loadError = ref("");
const effectiveError = ref("");
const changeError = ref("");
const notice = ref("");
type Access = "writable" | "readOnly" | "unknown";
const databaseAccess = ref<Access>("unknown");
const canConfirmEmpty = ref(false);
const selected = computed(() => !!(props.connectionId && props.database && props.principal && (props.kind === "user" || props.kind === "role")));
const draft = reactive({ scope: "database" as DbPermissionTarget["scope"], schema: "", object: "", column: "", permission: "", action: "grant" as DbPermissionAction });
const names = computed(() => databasePermissionNames(draft.scope));
const target = computed<DbPermissionTarget | undefined>(() => {
  const { scope, schema, object, column } = draft;
  if (scope === "database") return { scope };
  if (!schema.trim()) return undefined;
  if (scope === "schema") return { scope, schema };
  if (!object.trim()) return undefined;
  if (scope === "object") return { scope, schema, object };
  return column.trim() ? { scope, schema, object, column } : undefined;
});
const matches = computed(() => snapshot.value?.entries.filter((e) => e.permission === draft.permission && e.target.scope === target.value?.scope && e.target.schema === target.value?.schema && e.target.object === target.value?.object && e.target.column === target.value?.column) ?? []);
const chosenGrantor = ref("");
const unknownGrantor = computed(() => matches.value.some((entry) => !entry.grantor));
const change = computed<Change | undefined>(() => {
  if (!target.value || !names.value.includes(draft.permission) || unknownGrantor.value) return undefined;
  const original = matches.value.length > 1 ? matches.value.find((entry) => entry.grantor === chosenGrantor.value) : matches.value[0];
  if (matches.value.length && !original) return undefined;
  return { target: target.value, permission: draft.permission, action: draft.action, grantor: original?.grantor ?? undefined };
});

// Connection revisions are not reactive. Read the live store again at every async boundary,
// not just the computed values that drive the buttons.
function connectionStamp(id: string) {
  const config = store.getConfig(id);
  if (config?.id !== id || config.db_type !== "sqlserver" || !store.connectedIds.has(id) || store.isConnectionClosedByUser(id) || store.hasDisconnectInFlight(id)) return "";
  return `${store.connectionStateRevision(id)}:${connectionConfigFingerprint(config)}`;
}
function subjectKey({ connectionId, database, kind, principal }: Selection) {
  return JSON.stringify([connectionId, database, kind, principal]);
}
function sameSelection(a: Selection, b: Selection) {
  return a.connectionId === b.connectionId && a.database === b.database && a.kind === b.kind && a.principal === b.principal;
}
function current(owner: Source) {
  if (source.value !== owner || !sameSelection(props, owner)) return false;
  if (connectionStamp(owner.connectionId) === owner.stamp) return true;
  resetView();
  loadError.value = s("changed");
  if (writeInFlight?.source === owner) changeError.value = s("unknownOutcome", { reason: loadError.value });
  return false;
}
function writeBlock() {
  const config = store.getConfig(props.connectionId);
  if (!config || connectionIsEffectivelyReadOnly(config)) return s(config ? "readOnly" : "changed");
  if (databaseAccess.value !== "writable") return s(databaseAccess.value === "readOnly" ? "databaseReadOnly" : "unknownAccess");
  return "";
}
const writeWarning = computed(writeBlock);
const busyHere = computed(() => !!submitting.value && submitting.value.source === source.value);
let writeInFlight: { source: Source; result: Promise<QueryResult> } | undefined;
// Remember only the catalog identity, not a previous subject's draft, SQL, or permission rows.
const awaitingReadback = new Map<string, Pick<Snapshot, "databaseId" | "principalId" | "sid">>();

function clearEffective() {
  checking.value = false;
  effective.value = undefined;
  effectiveError.value = "";
}
function clearReview() {
  preparing.value = false;
  review.value = undefined;
  changeError.value = "";
  notice.value = "";
}
function resetData() {
  snapshot.value = undefined;
  databaseAccess.value = "unknown";
  canConfirmEmpty.value = false;
  Object.assign(draft, { scope: "database", schema: "", object: "", column: "", permission: "", action: "grant" });
  clearEffective();
  clearReview();
}
function resetView() {
  source.value = undefined;
  reading.value = false;
  loadError.value = "";
  resetData();
}
watch(
  () => draft.scope,
  () => {
    draft.schema = draft.object = draft.column = draft.permission = "";
  },
  { flush: "sync" },
);
watch(
  [target, () => draft.permission],
  () => {
    chosenGrantor.value = "";
  },
  { flush: "sync" },
);
watch(target, clearEffective, { flush: "sync" });
watch(change, clearReview, { flush: "sync" });

function resultError(result: QueryResult) {
  if (result.error != null || result.execution_error) return formatError(result.error ?? result.rows?.[0]?.[0] ?? s("queryFailed")) || s("queryFailed");
}
function recordFailure(owner: Source, message: string) {
  // A late error must not mark a replacement session disconnected.
  if (current(owner) && store.recordConnectionLostError(owner.connectionId, message)) {
    resetView();
    loadError.value = s("disconnected");
    return true;
  }
  return false;
}

async function readDatabaseAccess(owner: Source, before: Snapshot): Promise<{ access: Access; canConfirmEmpty: boolean }> {
  const result = await executeQuery(owner.connectionId, owner.database, "SELECT DB_NAME() AS database_name, CONVERT(nvarchar(60), DATABASEPROPERTYEX(DB_NAME(), N'Updateability')) AS updateability, USER_ID() AS reader_id;");
  const error = resultError(result);
  if (error) throw new Error(error);
  const columns = ["database_name", "updateability", "reader_id"];
  const row = result.rows?.[0];
  if (result.truncated || result.has_more || result.columns?.length !== columns.length || !columns.every((key, i) => result.columns[i] === key) || result.rows?.length !== 1 || row?.length !== columns.length || row[0] !== owner.database) {
    return { access: "unknown", canConfirmEmpty: false };
  }
  return {
    access: row[1] === "READ_WRITE" ? "writable" : row[1] === "READ_ONLY" ? "readOnly" : "unknown",
    // SQL Server may filter sys.database_permissions without reporting an error.
    canConfirmEmpty: row[2] != null && (String(row[2]) === "1" || String(row[2]) === String(before.principalId)),
  };
}

async function load(owner: Source) {
  resetView();
  source.value = owner;
  reading.value = true;
  try {
    // Returning to a subject while its write is still in flight must not read the pre-write state.
    if (writeInFlight && writeInFlight.source.stamp === owner.stamp && sameSelection(writeInFlight.source, owner)) await writeInFlight.result.catch(() => undefined);
    if (!current(owner)) return false;
    const result = await readDatabasePermissions(owner.connectionId, owner.database, owner.kind, owner.principal);
    if (!current(owner)) return false;
    if (!Array.isArray(result?.entries)) throw new Error(s("queryFailed"));
    if (result.database !== owner.database || result.kind !== owner.kind || result.principal !== owner.principal || (result.connectionId !== undefined && result.connectionId !== owner.connectionId)) throw new Error(s("changed"));
    const key = subjectKey(owner),
      prior = awaitingReadback.get(key);
    if (prior && (result.databaseId !== prior.databaseId || result.principalId !== prior.principalId || result.sid !== prior.sid)) throw new Error(s("principalChanged"));
    awaitingReadback.delete(key);
    snapshot.value = result;
    try {
      const status = await readDatabaseAccess(owner, result);
      if (!current(owner)) return false;
      databaseAccess.value = status.access;
      canConfirmEmpty.value = status.canConfirmEmpty;
    } catch (err) {
      if (!current(owner) || recordFailure(owner, formatError(err))) return false;
      changeError.value = formatError(err);
    }
    return true;
  } catch (err) {
    if (current(owner)) {
      const detail = formatError(err);
      recordFailure(owner, detail);
      loadError.value = s("unavailable", { reason: detail });
    }
    return false;
  } finally {
    if (source.value === owner) reading.value = false;
  }
}
function refresh() {
  const stamp = selected.value ? connectionStamp(props.connectionId) : "";
  if (stamp) return load({ ...props, stamp });
  resetView();
  if (selected.value) loadError.value = s("disconnected");
}
// Batch prop updates: never query a new database with the previous render's principal.
watch([() => props.connectionId, () => props.database, () => props.kind, () => props.principal], refresh, { immediate: true });
watch(
  () => connectionStamp(props.connectionId),
  () => {
    if (source.value) current(source.value);
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  source.value = undefined;
});

function qualifiedName(item: DbPermissionTarget) {
  const parts = item.scope === "database" ? [props.database] : item.scope === "schema" ? [item.schema] : [item.schema, item.object];
  return parts.map((part) => (part ? quoteSqlServerIdentifier(part) : "—")).join(".");
}
function useEntry(entry: DbExplicitPermission) {
  draft.scope = entry.target.scope;
  draft.schema = entry.target.schema ?? "";
  draft.object = entry.target.object ?? "";
  draft.column = entry.target.column ?? "";
  draft.permission = entry.permission;
  draft.action = "revoke";
  chosenGrantor.value = entry.grantor ?? "";
}
async function checkEffective() {
  const owner = source.value,
    before = snapshot.value,
    item = target.value;
  if (!owner || !before || !item || owner.kind !== "user" || checking.value || !current(owner)) return;
  clearEffective();
  checking.value = true;
  const stillHere = () => current(owner) && snapshot.value === before && target.value === item;
  try {
    const permissions = await readEffectiveDatabasePermissions(owner.connectionId, before, item);
    if (stillHere()) effective.value = permissions;
  } catch (err) {
    if (stillHere() && !recordFailure(owner, formatError(err))) effectiveError.value = s("effectiveFailed", { reason: formatError(err) });
  } finally {
    if (stillHere()) checking.value = false;
  }
}
function prepare(owner: Source, before: Snapshot, item: Change) {
  return prepareDatabasePermission(owner.connectionId, before, item.target, item.permission, item.action, item.grantor);
}
async function preview() {
  const owner = source.value,
    before = snapshot.value,
    item = change.value;
  if (!owner || !before || !item || busyHere.value || preparing.value || !current(owner) || writeBlock()) return;
  clearReview();
  preparing.value = true;
  const stillHere = () => current(owner) && snapshot.value === before && change.value === item;
  try {
    const sql = await prepare(owner, before, item);
    if (!stillHere() || writeBlock()) return;
    if (!sql.trim()) throw new Error(s("queryFailed"));
    review.value = { source: owner, snapshot: before, change: item, sql };
  } catch (err) {
    if (stillHere() && !recordFailure(owner, formatError(err))) changeError.value = s("previewFailed", { reason: formatError(err) });
  } finally {
    if (stillHere()) preparing.value = false;
  }
}
function stillReviewed(plan: Review) {
  return current(plan.source) && review.value === plan && snapshot.value === plan.snapshot && change.value === plan.change && !writeBlock();
}
async function verifyReview(plan: Review) {
  if (!stillReviewed(plan)) return false;
  const { access } = await readDatabaseAccess(plan.source, plan.snapshot);
  if (!stillReviewed(plan)) return false;
  if (access !== "writable") {
    databaseAccess.value = access;
    throw new Error(writeBlock());
  }
  const sql = await prepare(plan.source, plan.snapshot, plan.change);
  if (!stillReviewed(plan)) return false;
  if (sql !== plan.sql) throw new Error(s("previewChanged"));
  return true;
}
async function execute() {
  const plan = review.value;
  if (!plan || submitting.value || !stillReviewed(plan)) return;
  const owner = plan.source;
  submitting.value = plan;
  notice.value = changeError.value = "";
  let sent = false;
  let reportedError: string | undefined;
  try {
    if (!(await verifyReview(plan)) || !stillReviewed(plan)) return;
    const applied = await executeWithProductionContextGuard({
      connection: store.getConfig(owner.connectionId),
      database: owner.database,
      scope: "database",
      source: s("title"),
      reviewText: plan.sql,
      execute: async () => {
        if (!(await verifyReview(plan)) || !stillReviewed(plan)) return;
        sent = true;
        const { databaseId, principalId, sid } = plan.snapshot;
        awaitingReadback.set(subjectKey(owner), { databaseId, principalId, sid });
        resetData();
        const result = executeQuery(owner.connectionId, owner.database, plan.sql, undefined, undefined, { executionMode: "simple" });
        writeInFlight = { source: owner, result };
        const response = await result;
        // A resolved transport promise is not necessarily a successful SQL statement.
        if (!response) throw new Error(s("queryFailed"));
        reportedError = resultError(response);
        if (reportedError) throw new Error(reportedError);
        if (!Array.isArray(response.rows) || !Array.isArray(response.columns)) throw new Error(s("queryFailed"));
        return true;
      },
    });
    if (!current(owner)) return;
    if (!applied) {
      if (review.value === plan) notice.value = s("notSent");
      return;
    }
    const readback = { ...owner };
    const reloaded = await load(readback);
    if (current(readback)) {
      if (reloaded) notice.value = s("executed", { principal: owner.principal });
      else changeError.value = s("readbackFailed");
    }
  } catch (err) {
    if (current(owner) && (sent || review.value === plan)) {
      const reason = formatError(err);
      resetData();
      const disconnected = recordFailure(owner, reason);
      changeError.value = sent ? s(reportedError && !disconnected ? "serverError" : "unknownOutcome", { reason }) : `${s("notSent")} ${reason}`;
    }
  } finally {
    writeInFlight = undefined;
    submitting.value = undefined;
  }
}
</script>

<template>
  <section class="grid min-w-0 gap-3 rounded-md border p-3 text-sm" :aria-labelledby="`${uid}-title`">
    <header class="flex flex-wrap items-start justify-between gap-2">
      <div class="min-w-0">
        <h3 :id="`${uid}-title`" class="font-medium">{{ s("title") }}</h3>
        <p v-if="selected" class="break-words text-xs text-muted-foreground">{{ s(kind === "user" ? "userContext" : "roleContext", { database, principal }) }}</p>
      </div>
      <Button type="button" variant="outline" size="sm" :disabled="!selected || reading || busyHere" @click="refresh">{{ s("refresh") }}</Button>
    </header>
    <p v-if="!selected" class="text-muted-foreground">{{ s("selectPrincipal") }}</p>
    <p v-else-if="reading" role="status" class="text-muted-foreground">{{ s("loading") }}</p>
    <p v-else-if="busyHere && !snapshot" role="status" class="text-muted-foreground">{{ s("executing") }}</p>
    <p v-if="loadError" role="alert" class="break-words text-destructive">{{ loadError }}</p>
    <p v-if="changeError" role="alert" class="break-words text-destructive">{{ changeError }}</p>
    <p v-if="notice" role="status" class="text-muted-foreground">{{ notice }}</p>
    <template v-if="snapshot && !reading">
      <section class="grid min-w-0 gap-1">
        <h4 class="font-medium">{{ s("explicit") }}</h4>
        <p class="text-xs text-muted-foreground">{{ s("explicitHint") }}</p>
        <p v-if="!snapshot.entries.length" class="py-1 text-muted-foreground">{{ s(canConfirmEmpty ? "noExplicit" : "limitedVisibility") }}</p>
        <div v-else class="max-h-52 overflow-auto rounded-md border">
          <table class="w-full text-left text-xs">
            <thead class="sticky top-0 bg-muted text-muted-foreground">
              <tr>
                <th v-for="key in ['scope', 'qualifiedName', 'columnName', 'permission', 'grantor', 'state', 'action']" :key="key" scope="col" class="px-2 py-1.5">{{ s(key) }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(entry, index) in snapshot.entries" :key="index" class="border-t">
                <td class="px-2 py-1">{{ s(`scopes.${entry.target.scope}`) }}</td>
                <td class="whitespace-pre px-2 py-1 font-mono">{{ qualifiedName(entry.target) }}</td>
                <td class="whitespace-pre px-2 py-1 font-mono">{{ entry.target.column ?? "—" }}</td>
                <td class="px-2 py-1">{{ entry.permission }}</td>
                <td class="whitespace-pre px-2 py-1">{{ entry.grantor ?? s("unknownGrantor") }}</td>
                <td class="px-2 py-1">{{ entry.state }} · {{ s(`actions.${stateAction[entry.state]}`) }}</td>
                <td class="px-2 py-1">
                  <Button type="button" size="sm" variant="ghost" :disabled="busyHere" @click="useEntry(entry)">{{ s("useEntry") }}</Button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <fieldset class="grid min-w-0 gap-2 border-t pt-2">
        <legend class="pr-2 font-medium">{{ s("target") }}</legend>
        <div class="grid gap-2 sm:grid-cols-2">
          <div class="grid gap-1">
            <Label :for="`${uid}-scope`">{{ s("scope") }}</Label
            ><select :id="`${uid}-scope`" v-model="draft.scope" :class="selectClass">
              <option v-for="scope in scopes" :key="scope" :value="scope">{{ s(`scopes.${scope}`) }}</option>
            </select>
          </div>
          <div v-if="draft.scope !== 'database'" class="grid gap-1">
            <Label :for="`${uid}-schema`">{{ s("schemaName") }}</Label
            ><Input :id="`${uid}-schema`" v-model="draft.schema" maxlength="128" />
          </div>
          <div v-if="draft.scope === 'object' || draft.scope === 'column'" class="grid gap-1">
            <Label :for="`${uid}-object`">{{ s("objectName") }}</Label
            ><Input :id="`${uid}-object`" v-model="draft.object" maxlength="128" />
          </div>
          <div v-if="draft.scope === 'column'" class="grid gap-1">
            <Label :for="`${uid}-column`">{{ s("columnName") }}</Label
            ><Input :id="`${uid}-column`" v-model="draft.column" maxlength="128" />
          </div>
        </div>
        <p v-if="draft.scope !== 'database'" class="text-xs text-muted-foreground">{{ s("targetHint") }}</p>
      </fieldset>
      <section class="grid gap-1 border-t pt-2">
        <h4 class="font-medium">{{ s("effective") }}</h4>
        <p class="text-xs text-muted-foreground">{{ s(kind === "role" ? "roleHint" : "effectiveHint") }}</p>
        <template v-if="kind === 'user'">
          <Button type="button" size="sm" variant="outline" class="justify-self-start" :disabled="!target || checking || busyHere" @click="checkEffective">{{ s("checkEffective") }}</Button>
          <p v-if="checking" role="status">{{ s("checking") }}</p>
          <p v-else-if="effectiveError" role="alert" class="break-words text-destructive">{{ effectiveError }}</p>
          <template v-else-if="effective"
            ><p v-if="!effective.length">{{ s("noEffective") }}</p>
            <ul v-else class="flex flex-wrap gap-2">
              <li v-for="name in effective" :key="name" class="rounded bg-muted px-2 py-1 font-mono text-xs">{{ name }}</li>
            </ul></template
          >
        </template>
      </section>
      <fieldset class="grid min-w-0 gap-2 border-t pt-2">
        <legend class="pr-2 font-medium">{{ s("change") }}</legend>
        <p v-if="writeWarning" role="status" class="text-xs text-muted-foreground">{{ writeWarning }}</p>
        <div class="grid gap-2 sm:grid-cols-2">
          <div class="grid gap-1">
            <Label :for="`${uid}-permission`">{{ s("permission") }}</Label
            ><select :id="`${uid}-permission`" v-model="draft.permission" :class="selectClass" :disabled="!!writeWarning">
              <option disabled value="">{{ s("choosePermission") }}</option>
              <option v-for="name in names" :key="name" :value="name">{{ name }}</option>
            </select>
          </div>
          <div class="grid gap-1">
            <Label :for="`${uid}-action`">{{ s("action") }}</Label
            ><select :id="`${uid}-action`" v-model="draft.action" :class="selectClass" :disabled="!!writeWarning">
              <option v-for="action in actions" :key="action" :value="action">{{ s(`actions.${action}`) }}</option>
            </select>
          </div>
          <div v-if="matches.length > 1 && !unknownGrantor" class="grid gap-1">
            <Label :for="`${uid}-grantor`">{{ s("grantor") }}</Label>
            <select :id="`${uid}-grantor`" v-model="chosenGrantor" :class="selectClass" :disabled="!!writeWarning">
              <option disabled value="">{{ s("chooseGrantor") }}</option>
              <option v-for="entry in matches" :key="entry.grantor!" :value="entry.grantor">{{ entry.grantor }}</option>
            </select>
          </div>
        </div>
        <p v-if="unknownGrantor" class="text-xs text-muted-foreground">{{ s("noGrantor") }}</p>
        <p class="text-xs text-muted-foreground">{{ s("previewHint") }}</p>
        <Button type="button" size="sm" variant="outline" class="justify-self-start" :disabled="!change || !!writeWarning || preparing || busyHere" @click="preview">{{ s("preview") }}</Button>
        <pre v-if="review" class="max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-2 text-xs" :aria-label="s('preview')">{{ review.sql }}</pre>
        <Button type="button" size="sm" class="justify-self-start" :disabled="!review || !!writeWarning || !!submitting" @click="execute">{{ s("execute") }}</Button>
      </fieldset>
    </template>
  </section>
</template>
