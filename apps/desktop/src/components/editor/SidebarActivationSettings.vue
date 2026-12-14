<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { normalizeSidebarNodeOpenAction, normalizeSidebarTableGroupOpenAction, type SidebarActivation, type SidebarConnectionOpenAction, type SidebarDatabaseNodeOpenAction, type SidebarTableGroupOpenAction } from "@/lib/sidebar/treeNodeClick";

const props = defineProps<{
  activation: SidebarActivation;
  connectionOpenAction: SidebarConnectionOpenAction;
  databaseNodeAction: SidebarDatabaseNodeOpenAction;
  schemaNodeAction: SidebarDatabaseNodeOpenAction;
  tableGroupAction: SidebarTableGroupOpenAction;
  showPinnedObjects: boolean;
  columnAction: "structure" | "query";
}>();
const emit = defineEmits<{
  "update:activation": [value: SidebarActivation];
  "update:connectionOpenAction": [value: SidebarConnectionOpenAction];
  "update:databaseNodeAction": [value: SidebarDatabaseNodeOpenAction];
  "update:schemaNodeAction": [value: SidebarDatabaseNodeOpenAction];
  "update:tableGroupAction": [value: SidebarTableGroupOpenAction];
  "update:showPinnedObjects": [value: boolean];
  "update:columnAction": [value: "structure" | "query"];
}>();
const { t } = useI18n();

const databaseNodeFields = [
  { field: "databaseNodeAction", id: "sidebar-database-node-open-action" },
  { field: "schemaNodeAction", id: "sidebar-schema-node-open-action" },
  { field: "tableGroupAction", id: "sidebar-table-group-open-action" },
] as const;

function setDatabaseNodeAction(field: (typeof databaseNodeFields)[number]["field"], value: unknown) {
  if (field === "tableGroupAction") {
    const action = normalizeSidebarTableGroupOpenAction(value);
    if (action) emit("update:tableGroupAction", action);
    return;
  }
  const action = normalizeSidebarNodeOpenAction(value);
  if (!action) return;
  if (field === "databaseNodeAction") emit("update:databaseNodeAction", action);
  else emit("update:schemaNodeAction", action);
}
</script>

<template>
  <div class="space-y-5">
    <div class="settings-item flex items-center justify-between gap-4 rounded-md border bg-muted/20 px-3 py-2">
      <div class="flex items-center gap-2">
        <Label for="sidebar-show-pinned-objects">{{ t("settings.sidebarShowPinnedObjects") }}</Label>
      </div>
      <Switch id="sidebar-show-pinned-objects" :model-value="showPinnedObjects" @update:model-value="(value) => emit('update:showPinnedObjects', Boolean(value))" />
    </div>

    <div class="space-y-2">
      <Label>{{ t("settings.sidebarActivation") }}</Label>
      <div class="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" class="h-auto justify-start border p-3" :class="activation === 'single' ? 'dbx-choice-selected' : ''" @click="emit('update:activation', 'single')">
          <div class="text-left">
            <div class="text-sm font-medium">
              {{ t("settings.sidebarActivationSingle") }}
            </div>
            <div class="text-xs text-muted-foreground">
              {{ t("settings.sidebarActivationSingleDescription") }}
            </div>
          </div>
        </Button>
        <Button type="button" variant="outline" class="h-auto justify-start border p-3" :class="activation === 'double' ? 'dbx-choice-selected' : ''" @click="emit('update:activation', 'double')">
          <div class="text-left">
            <div class="text-sm font-medium">
              {{ t("settings.sidebarActivationDouble") }}
            </div>
            <div class="text-xs text-muted-foreground">
              {{ t("settings.sidebarActivationDoubleDescription") }}
            </div>
          </div>
        </Button>
      </div>
    </div>

    <fieldset class="space-y-2">
      <legend class="text-sm font-medium">{{ t("settings.sidebarDatabaseNodeOpenActions") }}</legend>
      <div class="grid gap-2 sm:grid-cols-3">
        <div v-for="{ field, id } in databaseNodeFields" :key="field" class="min-w-0 space-y-2">
          <Label :for="id">{{ field === "databaseNodeAction" ? t("settings.sidebarDatabaseNodeOpenAction") : field === "schemaNodeAction" ? t("settings.sidebarSchemaNodeOpenAction") : t("settings.sidebarTableGroupOpenAction") }}</Label>
          <Select :model-value="props[field]" @update:model-value="(value) => setDatabaseNodeAction(field, value)">
            <SelectTrigger :id="id" class="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="default-query">{{ t("settings.sidebarConnectionOpenActionDefaultQuery") }}</SelectItem>
              <SelectItem value="new-query">{{ t("settings.sidebarConnectionOpenActionNewQuery") }}</SelectItem>
              <SelectItem value="browse-objects">{{ t("contextMenu.openObjectBrowser") }}</SelectItem>
              <SelectItem v-if="field === 'tableGroupAction'" value="expand">{{ t("settings.sidebarTableGroupOpenActionExpand") }}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
    </fieldset>

    <div class="space-y-2">
      <Label for="sidebar-connection-open-action">{{ t("settings.sidebarConnectionOpenAction") }}</Label>
      <Select :model-value="connectionOpenAction" @update:model-value="(value) => emit('update:connectionOpenAction', value === 'default-query' ? 'default-query' : 'new-query')">
        <SelectTrigger id="sidebar-connection-open-action"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="default-query">{{ t("settings.sidebarConnectionOpenActionDefaultQuery") }}</SelectItem>
          <SelectItem value="new-query">{{ t("settings.sidebarConnectionOpenActionNewQuery") }}</SelectItem>
        </SelectContent>
      </Select>
      <p class="text-xs text-muted-foreground">{{ t("settings.sidebarConnectionOpenActionDescription") }}</p>
    </div>

    <div class="space-y-2">
      <Label for="sidebar-column-double-click-action">{{ t("settings.sidebarColumnDoubleClickAction") }}</Label>
      <Select :model-value="columnAction" @update:model-value="(value) => emit('update:columnAction', value === 'query' ? 'query' : 'structure')">
        <SelectTrigger id="sidebar-column-double-click-action"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="structure">{{ t("settings.sidebarColumnDoubleClickStructure") }}</SelectItem>
          <SelectItem value="query">{{ t("settings.sidebarColumnDoubleClickQuery") }}</SelectItem>
        </SelectContent>
      </Select>
      <p class="text-xs text-muted-foreground">{{ t("settings.sidebarColumnDoubleClickDescription") }}</p>
    </div>
  </div>
</template>
