export type SqlServerLinkedServerStatus = "available" | "unsupported" | "denied" | "error";

export interface SqlServerLinkedServerOptions {
  dataAccess: boolean;
  remoteLogin: boolean;
  rpc: boolean;
  rpcOut: boolean;
  remoteProcTransactionPromotion?: boolean | null;
  collationCompatible: boolean;
  usesRemoteCollation: boolean;
  collationName: string | null;
  connectTimeout: number | null;
  queryTimeout: number | null;
}

export interface SqlServerLinkedServerLogin {
  localLogin: string | null;
  usesSelfCredential: boolean;
  remoteName: string | null;
}

export interface SqlServerLinkedServerProvider {
  name: string;
  parseName: string | null;
  description: string | null;
}

export interface SqlServerLinkedServerDetails {
  status: SqlServerLinkedServerStatus;
  reason: string | null;
  name: string;
  product: string | null;
  provider: string | null;
  dataSource: string | null;
  location: string | null;
  providerString: string | null;
  catalog: string | null;
  modifyDate: string | null;
  options: SqlServerLinkedServerOptions;
  logins: SqlServerLinkedServerLogin[];
  loginsReason: string | null;
  providers: SqlServerLinkedServerProvider[];
  providersReason: string | null;
}

export interface SqlServerLinkedServerTest {
  status: SqlServerLinkedServerStatus;
  message: string | null;
}

export interface SqlServerLinkedServerSource {
  connectionId: string;
  /** `null` opens the dialog to create a new linked server. */
  server: string | null;
}

export type SqlServerLinkedServerOutcome = { status: "applied" } | { status: "rejected"; reason: string } | { status: "serverError"; code: number; message: string | null; completedOperations?: number | null } | { status: "encryptionRequired" } | { status: "unknown" };

export type SqlServerLinkedServerOptionName = "dataAccess" | "rpc" | "rpcOut" | "remoteProcTransactionPromotion" | "useRemoteCollation" | "collationName" | "connectTimeout" | "queryTimeout" | "collationCompatible";

export interface SqlServerLinkedServerOptionInput {
  name: SqlServerLinkedServerOptionName;
  value: string;
}

export interface SqlServerLinkedServerLoginInput {
  /** `null` maps every local login that has no explicit mapping. */
  localLogin: string | null;
  remove: boolean;
  withoutSecurityContext?: boolean;
  usesSelf: boolean;
  remoteUser: string | null;
  remotePassword: string | null;
}

export type SqlServerLinkedServerRequest =
  | {
      kind: "create";
      name: string;
      product: string | null;
      provider: string | null;
      dataSource: string | null;
      location: string | null;
      providerString: string | null;
      catalog: string | null;
      logins: SqlServerLinkedServerLoginInput[];
      options: SqlServerLinkedServerOptionInput[];
    }
  | { kind: "saveLogins"; name: string; logins: SqlServerLinkedServerLoginInput[] }
  | { kind: "saveOptions"; name: string; options: SqlServerLinkedServerOptionInput[] }
  | { kind: "drop"; name: string };

/** Allowlist the intent: recovery must never retain credentials or a replayable request. */
export function linkedServerIntent(request: SqlServerLinkedServerRequest) {
  const fields = ["product", "provider", "dataSource", "location", "catalog"] as const;
  return {
    name: request.name,
    kind: request.kind,
    fields: request.kind === "create" ? fields.flatMap((key) => (request[key] == null ? [] : [{ key, value: request[key] }])) : [],
    logins: "logins" in request ? request.logins.map(({ localLogin, remove, usesSelf, withoutSecurityContext, remoteUser }) => ({ localLogin, remove, usesSelf, withoutSecurityContext, remoteUser })) : [],
    options: "options" in request ? request.options.map(({ name, value }) => ({ name: name === "useRemoteCollation" ? ("usesRemoteCollation" as const) : name, value })) : [],
  };
}

export function compareLinkedServer(intent: ReturnType<typeof linkedServerIntent>, result: SqlServerLinkedServerDetails | null) {
  const row = result?.status === "available" && result.name === intent.name ? result : null;
  const compare = (expected: string, actual: unknown) => (actual == null ? null : expected === String(actual));
  return {
    visible: !!row,
    fields: intent.fields.map(({ key, value }) => compare(value, row?.[key])),
    logins: intent.logins.map((login) => {
      const entries = row && !row.loginsReason ? row.logins.filter((item) => item.localLogin === login.localLogin) : [];
      // Catalog metadata can be filtered by login. An absent row is never proof of removal.
      if (entries.length !== 1) return null;
      const actual = entries[0];
      if (login.remove || login.usesSelf !== actual.usesSelfCredential) return false;
      if (login.withoutSecurityContext) return actual.remoteName === null;
      return login.usesSelf || (actual.remoteName == null ? null : actual.remoteName === login.remoteUser);
    }),
    options: intent.options.map(({ name, value }) => {
      const actual = row?.options[name];
      if (row && name === "collationName" && actual === null) return value.trim() === "";
      if (name === "connectTimeout" || name === "queryTimeout") {
        const seconds = value.trim();
        return actual == null ? null : /^\+?\d+$/.test(seconds) && Number(seconds) === actual;
      }
      return compare(value, actual);
    }),
  };
}
