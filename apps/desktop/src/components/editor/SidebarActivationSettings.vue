<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { SidebarActivation, SidebarConnectionOpenAction } from "@/lib/sidebar/treeNodeClick";

defineProps<{ activation: SidebarActivation; connectionOpenAction: SidebarConnectionOpenAction; showPinnedObjects: boolean; columnAction: "structure" | "query" }>();
const emit = defineEmits<{
  "update:activation": [value: SidebarActivation];
  "update:connectionOpenAction": [value: SidebarConnectionOpenAction];
  "update:showPinnedObjects": [value: boolean];
  "update:columnAction": [value: "structure" | "query"];
}>();
const { t } = useI18n();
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
