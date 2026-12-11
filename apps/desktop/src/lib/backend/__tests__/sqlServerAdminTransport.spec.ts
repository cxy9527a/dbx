import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as http from "../http";
import * as tauri from "../tauri";
import * as api from "../api";

const { invoke, appendDebugLog } = vi.hoisted(() => ({ invoke: vi.fn(), appendDebugLog: vi.fn() }));
vi.mock("../debugLog", () => ({ appendDebugLog }));
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

const connectionId = "Lab + West";
const jobId = "0A1B2C3D-0000-0000-0000-000000000001";
const server = "QA + 测#A";
const response = { status: "available" };

const reads = [
  {
    name: "getSqlServerAgentOverview",
    command: "get_sqlserver_agent_overview",
    route: "/api/query/sqlserver-agent/overview",
    args: [connectionId],
    invoke: { connectionId },
    query: { connection_id: connectionId },
  },
  {
    name: "getSqlServerAgentJob",
    command: "get_sqlserver_agent_job",
    route: "/api/query/sqlserver-agent/job",
    args: [connectionId, jobId],
    invoke: { connectionId, jobId },
    query: { connection_id: connectionId, job_id: jobId },
  },
  {
    name: "getSqlServerLinkedServerDetails",
    command: "get_sqlserver_linked_server_details",
    route: "/api/query/sqlserver-linked-server/details",
    args: [connectionId, server],
    invoke: { connectionId, server },
    query: { connection_id: connectionId, server },
  },
] as const;

describe("SQL Server Agent and linked server dual transport", () => {
  const fetch = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", fetch);
    fetch.mockImplementation(async () => new Response(JSON.stringify(response), { status: 200, headers: { "Content-Type": "application/json" } }));
    invoke.mockResolvedValue(response);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(reads)("$name keeps the same target on both adapters", async (operation) => {
    expect(await Reflect.apply(tauri[operation.name], undefined, operation.args)).toEqual(response);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(operation.command, operation.invoke);
    expect(await Reflect.apply(http[operation.name], undefined, operation.args)).toEqual(response);
    const url = new URL(String(fetch.mock.calls[0][0]), "http://localhost");
    expect(url.pathname).toBe(operation.route);
    for (const [key, value] of Object.entries(operation.query)) expect(url.searchParams.get(key)).toBe(value);
    expect(await Reflect.apply(api[operation.name], undefined, operation.args)).toEqual(response);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["applySqlServerAgent", () => api.applySqlServerAgent(connectionId, { kind: "stopJob", jobId })],
    ["applySqlServerLinkedServer", () => api.applySqlServerLinkedServer(connectionId, { kind: "drop", name: server })],
    ["previewSqlServerLinkedServerScript", () => api.previewSqlServerLinkedServerScript({ kind: "drop", name: server })],
  ] as const)("%s logs the failed operation without request or error details", async (operation, call) => {
    const error = new Error("synthetic transport failure");
    fetch.mockRejectedValueOnce(error);
    await expect(call()).rejects.toBe(error);
    expect(appendDebugLog).toHaveBeenLastCalledWith("error", "[DBX][api:error]", { operation, elapsedMs: expect.any(Number) });
  });

  it("posts the linked server test with the exact target", async () => {
    expect(await tauri.testSqlServerLinkedServer(connectionId, server)).toEqual(response);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("test_sqlserver_linked_server", { connectionId, server });
    expect(await http.testSqlServerLinkedServer(connectionId, server)).toEqual(response);
    const [url, init] = fetch.mock.calls[0];
    expect(new URL(String(url), "http://localhost").pathname).toBe("/api/query/sqlserver-linked-server/test");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ connectionId, server });
  });

  it("posts every change request to the route that applies it", async () => {
    const request = { kind: "stopJob", jobId } as const;
    expect(await tauri.applySqlServerAgent(connectionId, request)).toEqual(response);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("apply_sqlserver_agent", { connectionId, request });
    expect(await http.applySqlServerAgent(connectionId, request)).toEqual(response);
    const [agentUrl, agentInit] = fetch.mock.calls[0];
    expect(new URL(String(agentUrl), "http://localhost").pathname).toBe("/api/query/sqlserver-agent/apply");
    expect(agentInit.method).toBe("POST");
    expect(JSON.parse(agentInit.body)).toEqual({ connectionId, request });

    const linkedRequest = { kind: "drop", name: server } as const;
    expect(await tauri.applySqlServerLinkedServer(connectionId, linkedRequest)).toEqual(response);
    expect(invoke).toHaveBeenLastCalledWith("apply_sqlserver_linked_server", { connectionId, request: linkedRequest });
    expect(await http.applySqlServerLinkedServer(connectionId, linkedRequest)).toEqual(response);
    const [linkedUrl, linkedInit] = fetch.mock.calls[1];
    expect(new URL(String(linkedUrl), "http://localhost").pathname).toBe("/api/query/sqlserver-linked-server/apply");
    expect(JSON.parse(linkedInit.body)).toEqual({ connectionId, request: linkedRequest });

    fetch.mockImplementationOnce(async () => new Response(JSON.stringify("EXEC master.dbo.sp_dropserver;"), { status: 200, headers: { "Content-Type": "application/json" } }));
    expect(await http.previewSqlServerLinkedServerScript(linkedRequest)).toBe("EXEC master.dbo.sp_dropserver;");
    const [scriptUrl, scriptInit] = fetch.mock.calls[2];
    expect(new URL(String(scriptUrl), "http://localhost").pathname).toBe("/api/query/sqlserver-linked-server/script");
    expect(JSON.parse(scriptInit.body)).toEqual({ request: linkedRequest });
    invoke.mockResolvedValueOnce("preview");
    expect(await tauri.previewSqlServerLinkedServerScript(linkedRequest)).toBe("preview");
    expect(invoke).toHaveBeenLastCalledWith("preview_sqlserver_linked_server_script", { request: linkedRequest });
  });
});
