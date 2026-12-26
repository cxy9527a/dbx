// @vitest-environment happy-dom
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en";
import zhCN from "@/i18n/locales/zh-CN";
import zhTW from "@/i18n/locales/zh-TW";
import { sidebarTreeSecondaryValue } from "@/lib/sidebar/sidebarTreeLabel";
import { encodeSchemaTreeCache } from "@/lib/metadata/schemaTreeCache";
import { parseSqlServerLinkedSchema, sqlServerLinkedTableName } from "@/lib/database/sqlServerLinkedServers";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import type { ConnectionConfig, TreeNode } from "@/types/database";

const id = "fixture";
const server = { name: "West Hub", product: "SQL Server", provider: "Fixture", data_source: null };
const denied = "The SELECT permission was denied on sysservers (229).";
const unsupported = "This driver does not support browsing linked servers.";
const offline = "OLE DB provider for linked server 'West Hub' reported: connection timed out (10060).";

const api = vi.hoisted(() => ({
  listDatabases: vi.fn(),
  listSqlServerSidebarDatabases: vi.fn(),
  listSqlServerLinkedServers: vi.fn(),
  listSqlServerLinkedServerCatalogs: vi.fn(),
  listSqlServerLinkedServerSchemas: vi.fn(),
  listTables: vi.fn(),
  listObjects: vi.fn(),
  loadSchemaCache: vi.fn(),
  saveSchemaCache: vi.fn(),
  deleteSchemaCachePrefix: vi.fn(),
  checkConnectionHealth: vi.fn(),
  saveSidebarLayout: vi.fn(),
  listInstalledAgents: vi.fn(),
}));
vi.mock("@/lib/backend/api", () => api);
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => false }));

function fixture() {
  const store = useConnectionStore();
  store.connections = [{ id, name: "Catalog fixture", db_type: "sqlserver", driver_profile: "sqlserver-legacy", database: "master" } as ConnectionConfig];
  store.treeNodes = [{ id, connectionId: id, type: "connection", label: "Catalog fixture", children: [] }];
  store.connectedIds.add(id);
  return store;
}

function linkedParent(tree: TreeNode[]): TreeNode {
  return tree[0].children?.find((node) => node.id === `${id}:__server_objects`) ?? tree[0];
}

function linkedRoot(tree: TreeNode[]): TreeNode {
  return linkedParent(tree).children!.find((node) => node.type === "linked-server-root")!;
}

function label(node: TreeNode, locale = en.tree.linkedDirectory) {
  return sidebarTreeSecondaryValue(node, (key) => locale[key.split(".").pop() as keyof typeof locale]);
}

describe("SQL Server linked directory", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    setActivePinia(createPinia());
    api.listDatabases.mockResolvedValue([{ name: "Accounting", comment: null }]);
    api.listSqlServerSidebarDatabases.mockResolvedValue(null);
    api.listSqlServerLinkedServers.mockResolvedValue([server]);
    api.listObjects.mockResolvedValue([]);
    api.loadSchemaCache.mockResolvedValue(null);
    api.saveSchemaCache.mockResolvedValue(undefined);
    api.deleteSchemaCachePrefix.mockResolvedValue(undefined);
    api.checkConnectionHealth.mockResolvedValue(undefined);
    api.saveSidebarLayout.mockResolvedValue(undefined);
    api.listInstalledAgents.mockResolvedValue([]);
  });

  it("publishes local databases during the first read and retries a denied directory independently", async () => {
    let rejectRead!: (error: Error) => void;
    api.listSqlServerLinkedServers.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRead = reject;
        }),
    );
    const store = fixture();
    const loading = store.loadDatabases(id);
    await vi.waitFor(() => expect(api.listSqlServerLinkedServers).toHaveBeenCalledOnce());
    expect(store.treeNodes[0].children).toContainEqual(expect.objectContaining({ type: "database", label: "Accounting" }));
    rejectRead(new Error(denied));
    await loading;
    const root = linkedRoot(store.treeNodes);
    expect(root.type).toBe("linked-server-root");
    expect(root.children).toEqual([]);
    expect(root.isExpanded).toBe(false);
    expect(label(root)).toBe(`Access denied · ${denied}`);
    expect(label(root, zhCN.tree.linkedDirectory)).toBe(`无权查看 · ${denied}`);
    expect(root.linkedDirectoryStatus?.kind).toBe("denied");
    expect(store.isTreeNodeChildrenLoaded(root.id)).toBe(false);
    expect(store.connectedIds.has(id)).toBe(true);
    await store.refreshTreeNode(root);
    expect(root.children).toMatchObject([{ id: "fixture:__linked_servers:West%20Hub", linkedServer: "West Hub", comment: "SQL Server / Fixture" }]);
    expect(label(root)).toBeUndefined();
    expect(api.listSqlServerLinkedServers).toHaveBeenCalledTimes(2);
    expect(api.listDatabases).toHaveBeenCalledOnce();
  });

  it("refreshes a confirmed empty list and keeps the last good entries retryable after a failure", async () => {
    api.listSqlServerLinkedServers.mockResolvedValueOnce([]);
    const store = fixture();
    await store.loadDatabases(id);
    const root = linkedRoot(store.treeNodes);
    expect(label(root, zhTW.tree.linkedDirectory)).toBe("目錄是空的");
    expect(store.canUseLoadedTreeNodeToggle(root)).toBe(true);
    await store.refreshTreeNode(root);
    expect(root.children).toHaveLength(1);
    api.listSqlServerLinkedServers.mockRejectedValueOnce(denied);
    await expect(store.refreshTreeNode(root)).rejects.toBe(denied);
    expect(root.children?.[0].label).toBe(server.name);
    expect(label(root)).toContain(denied);
    expect(store.isTreeNodeChildrenLoaded(root.id)).toBe(false);
    api.listSqlServerLinkedServers.mockResolvedValueOnce([]);
    await store.loadTreeNodeChildren(root);
    expect(root.children).toEqual([]);
    expect(label(root)).toBe("No entries");
    expect(api.listSqlServerLinkedServers).toHaveBeenCalledTimes(4);
  });

  it("keeps unsupported browsing and the remote provider's reason on their own nodes", async () => {
    const store = fixture();
    await store.loadDatabases(id);
    const remote = linkedRoot(store.treeNodes).children![0];
    api.listSqlServerLinkedServerCatalogs.mockRejectedValueOnce(unsupported).mockResolvedValue([{ name: "Sales" }]);
    await expect(store.loadTreeNodeChildren(remote)).rejects.toBe(unsupported);
    expect(label(remote, zhTW.tree.linkedDirectory)).toBe("此驅動程式不支援瀏覽連結伺服器目錄");
    expect(store.canUseLoadedTreeNodeToggle(remote)).toBe(false);
    await store.refreshTreeNode(remote);
    const catalog = remote.children![0];
    expect(label(remote)).toBeUndefined();
    api.listSqlServerLinkedServerSchemas.mockRejectedValueOnce(new Error(offline)).mockResolvedValue(["dbo"]);
    await expect(store.loadTreeNodeChildren(catalog)).rejects.toThrow(offline);
    expect(label(catalog)).toBe(`Directory unavailable · ${offline}`);
    expect(store.connectedIds.has(id)).toBe(true);
    await store.refreshTreeNode(catalog);
    expect(label(catalog)).toBeUndefined();
    const schema = catalog.children![0];
    expect(sqlServerLinkedTableName(parseSqlServerLinkedSchema(schema.schema)!, "Orders")).toBe("[West Hub].[Sales].[dbo].[Orders]");
    useSettingsStore().editorSettings.sidebarObjectDisplay = "simple";
    api.listTables.mockRejectedValueOnce(new Error(offline)).mockResolvedValue([]);
    await expect(store.loadTreeNodeChildren(schema)).rejects.toThrow(offline);
    expect(label(schema)).toContain(offline);
    expect(store.connectedIds.has(id)).toBe(true);
    await store.refreshTreeNode(schema);
    expect(label(schema)).toBe("No entries");
  });

  it("keeps a newer successful refresh when an older read fails late", async () => {
    const store = fixture();
    await store.loadDatabases(id);
    const root = linkedRoot(store.treeNodes);
    let rejectRead!: (reason: string) => void;
    api.listSqlServerLinkedServers.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRead = reject;
        }),
    );
    const older = store.loadSqlServerLinkedServers(id, { force: true });
    await vi.waitFor(() => expect(api.listSqlServerLinkedServers).toHaveBeenCalledTimes(2));
    api.listSqlServerLinkedServers.mockResolvedValueOnce([]);
    await store.refreshTreeNode(root);
    rejectRead(offline);
    await expect(older).rejects.toBe(offline);
    expect(label(root)).toBe("No entries");
    expect(store.canUseLoadedTreeNodeToggle(root)).toBe(true);
    expect(store.connectedIds.has(id)).toBe(true);
  });

  it("preserves the linked root and revalidates its directory when refreshing its parent", async () => {
    const store = fixture();
    await store.loadDatabases(id);
    const folder = linkedParent(store.treeNodes);
    const rootId = linkedRoot(store.treeNodes).id;
    linkedRoot(store.treeNodes).isExpanded = true;
    api.listSqlServerLinkedServers.mockRejectedValueOnce(denied);
    await store.refreshTreeNode(folder);
    expect(linkedRoot(store.treeNodes).id).toBe(rootId);
    expect(label(linkedRoot(store.treeNodes))).toContain(denied);
    expect(api.listSqlServerLinkedServers).toHaveBeenCalledTimes(2);
    await store.refreshTreeNode(folder);
    expect(linkedRoot(store.treeNodes).children?.[0].label).toBe(server.name);
    expect(label(linkedRoot(store.treeNodes))).toBeUndefined();
    expect(api.listSqlServerLinkedServers).toHaveBeenCalledTimes(3);
  });

  it("wraps the old linked root once and keeps Agent as a separate instance folder across cache restores", async () => {
    const remote: TreeNode = { id: `${id}:__linked_servers:Cached%20Hub`, type: "linked-server", label: "Cached Hub", connectionId: id, linkedServer: "Cached Hub" };
    const root: TreeNode = { id: `${id}:__linked_servers`, type: "linked-server-root", label: "tree.linkedServers", connectionId: id, database: "master", children: [remote] };
    let cached: TreeNode[] = [{ id: `${id}:Accounting`, type: "database", connectionId: id, database: "Accounting", label: "Accounting" }, root];
    for (let restore = 0; restore < 2; restore++) {
      setActivePinia(createPinia());
      api.loadSchemaCache.mockResolvedValueOnce(encodeSchemaTreeCache(cached));
      const store = fixture();
      await store.loadDatabases(id);
      cached = store.treeNodes[0].children!;
      expect(cached.filter((node) => node.type === "linked-server-root")).toHaveLength(0);
      expect(cached.filter((node) => node.type === "sqlserver-agent")).toMatchObject([{ id: `${id}:__sqlserver_agent` }]);
      expect(cached.filter((node) => node.type === "sqlserver-server-objects")).toMatchObject([
        {
          id: `${id}:__server_objects`,
          label: "tree.serverObjects",
          children: [{ id: root.id, type: root.type, label: root.label, children: [{ id: remote.id, linkedServer: remote.linkedServer }] }],
        },
      ]);
      await vi.waitFor(() => expect(linkedRoot(store.treeNodes).children?.[0].linkedServer).toBe(server.name));
    }
  });

  it("revalidates an error restored from the persisted connection tree", async () => {
    const root: TreeNode = { id: `${id}:__linked_servers`, type: "linked-server-root", label: "tree.linkedServers", connectionId: id, database: "master", children: [], linkedDirectoryStatus: { kind: "denied", reason: denied } };
    api.loadSchemaCache.mockResolvedValueOnce(encodeSchemaTreeCache([{ id: `${id}:Accounting`, type: "database", connectionId: id, database: "Accounting", label: "Accounting" }, root]));
    const store = fixture();
    await store.loadDatabases(id);
    await vi.waitFor(() => expect(linkedRoot(store.treeNodes).children?.[0].label).toBe(server.name));
    expect(label(linkedRoot(store.treeNodes))).toBeUndefined();
    expect(api.listSqlServerLinkedServers).toHaveBeenCalledOnce();
  });
});
