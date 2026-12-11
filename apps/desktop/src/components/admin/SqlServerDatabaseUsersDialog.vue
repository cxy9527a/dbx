<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2, Plus, RefreshCw, Trash2, UserRound, UsersRound } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { executeWithProductionContextGuard } from "@/lib/database/productionExecutionGuard";
import type { DbPrincipalKind } from "@/lib/database/sqlServerDatabasePermissions";
import { supportsSqlServerSecurity } from "@/lib/database/sqlServerSecurity";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import {
  buildAddSqlServerRoleMemberSql,
  buildCreateSqlServerUserSql,
  buildDropSqlServerRoleMemberSql,
  buildDropSqlServerUserSql,
  databasePrincipalChanged,
  databaseUserContextSql,
  guardDatabasePrincipalChange,
  readDatabaseUserContext,
  parseSqlServerAvailableLogins,
  parseSqlServerDatabaseRoles,
  parseSqlServerDatabaseUsers,
  parseSqlServerRoleMembers,
  sqlServerAvailableLoginsSql,
  sqlServerDatabaseRoleMembersSql,
  sqlServerDatabaseRolesSql,
  sqlServerDatabaseUsersSql,
  type DatabaseUserContext,
  type SqlServerAvailableLogin,
  type SqlServerDatabaseRole,
  type SqlServerDatabaseUser,
  type SqlServerRoleMember,
} from "@/lib/database/sqlServerDatabaseUsers";
import { useConnectionStore } from "@/stores/connectionStore";
import SqlServerDatabasePermissions from "./SqlServerDatabasePermissions.vue";

const { t } = useI18n();
const store = useConnectionStore();
const uid = useId();
const open = defineModel<boolean>("open", { default: false });
const props = withDefaults(defineProps<{ connectionId: string; database: string; initialKind?: DbPrincipalKind }>(), { initialKind: "user" });
const kind = ref<DbPrincipalKind>(props.initialKind);
const users = ref<SqlServerDatabaseUser[]>([]);
const roles = ref<SqlServerDatabaseRole[]>([]);
const members = ref<SqlServerRoleMember[]>([]);
const logins = ref<SqlServerAvailableLogin[]>([]);
const context = shallowRef<DatabaseUserContext>();
const selectedName = ref("");
const newUserName = ref("");
const loginId = ref("none");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const loginError = ref("");
const dropTarget = ref("");
let generation = 0;
const principals = computed(() => (kind.value === "user" ? users.value : roles.value));
const selected = computed(() => principals.value.find((item) => item.name === selectedName.value));
const selectedKey = computed(() => JSON.stringify([props.connectionId, props.database, context.value?.id, kind.value, selected.value?.name, selected.value?.id, selected.value?.sid]));
const currentUser = computed(() => (kind.value === "user" ? users.value.find((user) => user.name === selectedName.value) : undefined));
const roleMembers = computed(() => members.value.filter((entry) => entry.role === selectedName.value));
const memberRoles = computed(() => new Set(members.value.filter((entry) => entry.member === selectedName.value).map((entry) => entry.role)));
const config = computed(() => store.getConfig(props.connectionId));
const readOnly = computed(() => !supportsSqlServerSecurity(config.value) || connectionIsEffectivelyReadOnly(config.value) || !context.value?.writable);
const disabled = computed(() => readOnly.value || loading.value || saving.value || !context.value);
const stamp = () => {
  const live = store.getConfig(props.connectionId);
  if (!open.value || !props.database || live?.id !== props.connectionId || live.db_type !== "sqlserver" || !store.connectedIds.has(live.id) || store.isConnectionClosedByUser(live.id)) return "";
  return JSON.stringify([live.id, props.database, store.connectionStateRevision(live.id), connectionConfigFingerprint(live)]);
};

watch(
  selectedKey,
  () => {
    dropTarget.value = "";
  },
  { flush: "sync" },
);
watch(
  [stamp, () => props.initialKind],
  () => {
    kind.value = props.initialKind;
    selectedName.value = newUserName.value = "";
    loginId.value = "none";
    void load();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  generation++;
});

function selectKind(next: DbPrincipalKind) {
  if (kind.value === next) return;
  kind.value = next;
  selectedName.value = principals.value[0]?.name ?? "";
}

async function load() {
  const token = ++generation;
  const source = stamp();
  const { connectionId, database } = props;
  const selectedBefore = selectedName.value;
  context.value = undefined;
  users.value = [];
  roles.value = [];
  members.value = [];
  logins.value = [];
  dropTarget.value = loginError.value = error.value = "";
  loading.value = !!source;
  if (!source) {
    if (open.value) error.value = t("sqlServerDatabaseUsers.incomplete");
    return;
  }
  const query = (sql: string) => api.executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 5000, pageSize: 5000, executionMode: "simple" });
  const current = () => token === generation && stamp() === source;
  try {
    const db = readDatabaseUserContext(await query(databaseUserContextSql), database);
    if (!current()) return;
    if (db.major < 9) throw new Error(t("sqlServerDatabaseUsers.legacyCatalog"));
    const [userRows, roleRows, memberRows, availableLogins] = await Promise.all([
      query(sqlServerDatabaseUsersSql(db.major)).then(parseSqlServerDatabaseUsers),
      query(sqlServerDatabaseRolesSql()).then(parseSqlServerDatabaseRoles),
      query(sqlServerDatabaseRoleMembersSql()).then(parseSqlServerRoleMembers),
      query(sqlServerAvailableLoginsSql())
        .then(parseSqlServerAvailableLogins)
        .catch((cause: unknown) => {
          if (current()) loginError.value = t("sqlServerDatabaseUsers.loginsUnavailable", { reason: translateBackendError(t, cause) });
          return [];
        }),
    ]);
    if (!current()) return;
    users.value = userRows;
    roles.value = roleRows;
    members.value = memberRows;
    logins.value = availableLogins;
    if (!availableLogins.some((login) => String(login.id) === loginId.value)) loginId.value = "none";
    context.value = db;
    selectedName.value = principals.value.find((item) => item.name === selectedBefore)?.name ?? principals.value[0]?.name ?? "";
  } catch (cause) {
    if (current()) error.value = translateBackendError(t, cause);
  } finally {
    if (token === generation) loading.value = false;
  }
}

async function run(statement: string | null, user?: SqlServerDatabaseUser, role?: SqlServerDatabaseRole, login?: SqlServerAvailableLogin, wasMember?: boolean) {
  const db = context.value;
  const source = stamp();
  if (!statement || !db || !source || disabled.value) return false;
  const { connectionId, database } = props;
  const token = generation;
  const key = selectedKey.value;
  const current = () => token === generation && source === stamp() && selectedKey.value === key && context.value === db;
  let sent = false;
  saving.value = true;
  error.value = "";
  try {
    const sql = guardDatabasePrincipalChange(db, statement, user, role, login, wasMember);
    const accepted = await executeWithProductionContextGuard({
      connection: config.value,
      database,
      scope: "database",
      reviewText: sql,
      source: t("sqlServerDatabaseUsers.manage"),
      execute: async () => {
        if (!current() || readOnly.value) return false;
        sent = true;
        const result = await api.executeQuery(connectionId, database, sql, undefined, undefined, { executionMode: "simple" });
        if (result.error || result.execution_error) throw new Error(result.error ? formatError(result.error) : t("sqlServerDatabaseUsers.reload"));
        return true;
      },
    });
    if (!accepted || !current()) return false;
    await load();
    return source === stamp() && !!context.value;
  } catch (cause) {
    if (current()) {
      const reason = translateBackendError(t, cause);
      error.value = reason.includes(databasePrincipalChanged) ? t("sqlServerDatabaseUsers.incomplete") : reason;
      if (sent) {
        context.value = undefined;
        error.value += ` ${t("sqlServerDatabaseUsers.reload")}`;
      }
    }
    return false;
  } finally {
    saving.value = false;
  }
}

async function toggleRole(role: SqlServerDatabaseRole) {
  const user = currentUser.value,
    db = context.value;
  if (!user || !db || !role.sid || !user.sid) return;
  const wasMember = memberRoles.value.has(role.name);
  const build = wasMember ? buildDropSqlServerRoleMemberSql : buildAddSqlServerRoleMemberSql;
  await run(build(role.name, user.name, db.major), user, role, undefined, wasMember);
}

async function createUser() {
  const name = newUserName.value.trim();
  const login = logins.value.find((entry) => String(entry.id) === loginId.value);
  if (loginId.value !== "none" && !login?.sid) return;
  if (await run(buildCreateSqlServerUserSql({ user: name, login: login?.name }), undefined, undefined, login)) {
    selectedName.value = name;
    newUserName.value = "";
    loginId.value = "none";
  }
}

async function dropUser() {
  const user = currentUser.value;
  if (!user?.sid || disabled.value) return;
  if (dropTarget.value !== selectedKey.value) {
    dropTarget.value = selectedKey.value;
    return;
  }
  dropTarget.value = "";
  await run(buildDropSqlServerUserSql(user.name), user);
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex max-h-[86vh] min-h-0 flex-col border border-border !bg-background-solid text-foreground sm:max-w-5xl">
      <DialogHeader
        ><DialogTitle>{{ t("sqlServerDatabaseUsers.title", { database }) }}</DialogTitle></DialogHeader
      >
      <div class="flex flex-wrap items-center gap-2">
        <Button v-for="item in ['user', 'role'] as const" :key="item" size="sm" :variant="kind === item ? 'secondary' : 'outline'" :aria-pressed="kind === item" :disabled="saving" @click="selectKind(item)">{{
          t(item === "user" ? "sqlServerDatabaseUsers.users" : "sqlServerDatabaseUsers.roles")
        }}</Button>
        <span v-if="context" class="text-xs text-muted-foreground">{{ t(kind === "user" ? "sqlServerDatabaseUsers.userCount" : "sqlServerDatabaseUsers.roleCount", { count: principals.length }) }}</span>
        <Button variant="ghost" size="sm" class="ml-auto" :disabled="loading || saving" @click="load"><RefreshCw class="size-4" />{{ t("common.refresh") }}</Button>
      </div>
      <p v-if="context && readOnly" class="text-xs text-muted-foreground">{{ t("sqlServerDatabaseUsers.readOnlyHint") }}</p>
      <p v-if="error" role="alert" class="break-words text-sm text-destructive">{{ t("sqlServerDatabaseUsers.failed", { message: error }) }}</p>
      <p v-if="loading" role="status" class="flex items-center gap-2 text-sm"><Loader2 class="size-4 motion-safe:animate-spin" />{{ t("sqlServerDatabaseUsers.loading") }}</p>
      <div v-else-if="context" class="grid min-h-0 gap-3 overflow-auto sm:grid-cols-[minmax(10rem,15rem)_minmax(0,1fr)]">
        <div class="overflow-y-auto rounded-md border self-start sm:max-h-[62vh]">
          <Button v-for="item in principals" :key="item.id" size="sm" :variant="selectedName === item.name ? 'secondary' : 'ghost'" class="w-full justify-start rounded-none" :aria-pressed="selectedName === item.name" :disabled="saving" @click="selectedName = item.name">
            <UserRound v-if="kind === 'user'" class="size-4 shrink-0" /><UsersRound v-else class="size-4 shrink-0" /><span class="truncate">{{ item.name }}</span>
          </Button>
          <p v-if="!principals.length" class="p-2 text-xs text-muted-foreground">{{ t(kind === "user" ? "sqlServerDatabaseUsers.empty" : "sqlServerDatabaseUsers.emptyRoles") }}</p>
        </div>
        <div class="min-w-0 space-y-3">
          <section v-if="kind === 'user'" class="grid gap-2 rounded-md border p-3">
            <h3 class="text-sm font-medium">{{ t("sqlServerDatabaseUsers.newUser") }}</h3>
            <div class="flex flex-wrap items-end gap-2">
              <div class="grid gap-1">
                <Label :for="`${uid}-name`">{{ t("sqlServerDatabaseUsers.userName") }}</Label
                ><Input :id="`${uid}-name`" v-model="newUserName" maxlength="128" class="h-8 w-40" :disabled="disabled" />
              </div>
              <div class="grid gap-1">
                <Label :for="`${uid}-login`">{{ t("sqlServerDatabaseUsers.login") }}</Label>
                <Select v-model="loginId" :disabled="disabled"
                  ><SelectTrigger :id="`${uid}-login`" class="h-8 w-52"><SelectValue /></SelectTrigger
                  ><SelectContent
                    ><SelectItem value="none">{{ t("sqlServerDatabaseUsers.withoutLogin") }}</SelectItem
                    ><SelectItem v-for="login in logins" :key="login.id" :value="String(login.id)" :disabled="!login.sid">{{ login.name }}</SelectItem></SelectContent
                  ></Select
                >
              </div>
              <Button size="sm" :disabled="disabled || !buildCreateSqlServerUserSql({ user: newUserName.trim() })" @click="createUser"><Plus class="size-4" />{{ t("sqlServerDatabaseUsers.create") }}</Button>
            </div>
            <p v-if="loginError" role="status" class="text-xs text-muted-foreground">{{ loginError }}</p>
          </section>
          <section v-if="currentUser" class="grid gap-2 rounded-md border p-3">
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 class="font-mono text-sm">{{ currentUser.name }}</h3>
                <p class="text-xs text-muted-foreground">{{ currentUser.typeDesc }} · {{ currentUser.authentication || "—" }} · {{ t("sqlServerDatabaseUsers.defaultSchema") }} {{ currentUser.defaultSchema || "—" }}</p>
              </div>
              <Button variant="destructive" size="sm" :disabled="disabled || !currentUser.sid" @click="dropUser"><Trash2 class="size-4" />{{ dropTarget === selectedKey ? t("sqlServerDatabaseUsers.dropConfirm", { name: currentUser.name }) : t("sqlServerDatabaseUsers.drop") }}</Button>
            </div>
            <fieldset>
              <legend class="mb-1 text-xs font-medium">{{ t("sqlServerDatabaseUsers.roles") }}</legend>
              <div class="grid gap-1 sm:grid-cols-2">
                <label v-for="role in roles" :key="role.id" class="flex items-center gap-2 text-xs"
                  ><input type="checkbox" class="size-4 accent-primary" :checked="memberRoles.has(role.name)" :disabled="disabled || !role.sid || !currentUser.sid" @click.prevent="toggleRole(role)" />{{ role.name
                  }}<span v-if="role.isFixed" class="text-muted-foreground">{{ t("sqlServerDatabaseUsers.fixedRole") }}</span></label
                >
              </div>
            </fieldset>
          </section>
          <section v-else-if="selected" class="space-y-1 rounded-md border p-3">
            <h3 class="font-mono text-sm">{{ selected.name }}</h3>
            <h4 class="text-xs font-medium">{{ t("sqlServerDatabaseUsers.members") }}</h4>
            <ul v-if="roleMembers.length" class="list-inside list-disc text-xs">
              <li v-for="entry in roleMembers" :key="entry.member">{{ entry.member }}</li>
            </ul>
            <p v-else class="text-xs text-muted-foreground">{{ t("sqlServerDatabaseUsers.noMembers") }}</p>
          </section>
          <SqlServerDatabasePermissions v-if="selected" :key="selectedKey" :connection-id="connectionId" :database="database" :kind="kind" :principal="selected.name" />
        </div>
      </div>
      <DialogFooter
        ><Button variant="outline" @click="open = false">{{ t("common.close") }}</Button></DialogFooter
      >
    </DialogContent>
  </Dialog>
</template>
