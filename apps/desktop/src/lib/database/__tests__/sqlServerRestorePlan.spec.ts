import { describe, expect, it } from "vitest";
import { planRestoreSelection, readBackupMediaId, readRestoreDeviceHeader, readRestoreHeader, readRestoreMediaLabel, restoreSequenceSql, restoreSetKey, type RestoreBackupSet } from "../sqlServerMaintenanceSql";

const family = "18ac29ba-3cc9-41f1-8a7a-556172f29cea";
const fork = "ea892138-d120-4c11-89de-a85244ca2324";
const other = "ba14913a-57a4-4498-8417-300f3edd8902";
const local = (time: string) => `2024-02-29T${time}`;
const fullPath = "D:\\O'Brien\\订单.bak";
const diffPath = "\\\\nas\\归档\\差异.bak";
const firstPath = "E:\\logs\\z.trn";
const secondPath = "E:\\logs\\a.trn";
const common = { Position: 1, DatabaseName: "订单", FamilyGUID: family, FirstRecoveryForkID: fork, RecoveryForkID: fork, RecoveryModel: "FULL", IsCopyOnly: 0, IsDamaged: 0, HasBulkLoggedData: 0, BackupSize: "1048576" };
const fullHeader = {
  ...common,
  BackupType: 1,
  BackupSetGUID: "24420aee-05f9-4231-8011-bc048b181fb3",
  FirstLSN: "90071992547409930001",
  LastLSN: "90071992547409930010",
  BackupStartDate: local("08:00:00"),
  BackupFinishDate: local("08:10:00"),
};
const diffHeader = {
  ...common,
  BackupType: 5,
  BackupSetGUID: "b1ec1494-6736-4b83-a251-b47cc0797acd",
  DifferentialBaseGUID: fullHeader.BackupSetGUID,
  DifferentialBaseLSN: fullHeader.FirstLSN,
  FirstLSN: "90071992547409930015",
  LastLSN: "90071992547409930020",
  BackupStartDate: local("09:00:00"),
  BackupFinishDate: local("09:10:00"),
};
const log1Header = {
  ...common,
  BackupType: 2,
  BackupSetGUID: "a16e202c-9fbe-40b3-a07b-8fa118e7244e",
  FirstLSN: diffHeader.LastLSN,
  LastLSN: "90071992547409930030",
  LastValidRestoreTime: local("09:50:00"),
  BackupStartDate: local("10:00:00"),
  BackupFinishDate: local("10:05:00"),
};
const log2Header = {
  ...common,
  BackupType: 2,
  BackupSetGUID: "7202e909-d782-4644-b533-2cf523a4fb67",
  FirstLSN: log1Header.LastLSN,
  LastLSN: "90071992547409930040",
  LastValidRestoreTime: local("10:50:00"),
  BackupStartDate: local("11:00:00"),
  BackupFinishDate: local("11:05:00"),
};

type Header = Record<string, string | number | null>;
function read(header: Header, path: string): RestoreBackupSet {
  const sets = readRestoreHeader({ columns: Object.keys(header), rows: [Object.values(header)] }, path);
  expect(sets).toHaveLength(1);
  return sets![0]!;
}

const full = read(fullHeader, fullPath);
const diff = read(diffHeader, diffPath);
const first = read(log1Header, firstPath);
const second = read(log2Header, secondPath);
const reversed = [second, first, diff, full];
const moves = [{ logicalName: "Data", physicalName: "D:\\data\\订单.mdf" }];
function sql(sets: RestoreBackupSet[], stopAt?: string) {
  return restoreSequenceSql("订单]'库", "D:\\default.bak", sets, moves, false, undefined, stopAt);
}
function rejects(sets: RestoreBackupSet[], stopAt?: string) {
  expect(planRestoreSelection(sets, stopAt).error).toMatch(/\S/);
  expect(() => sql(sets, stopAt)).toThrow();
}

// Match seconds with an optional zero fraction, preserving the server's wall clock.
function expectLogTime(statement: string, time: string) {
  const literal = statement.match(/\bSTOPAT\s*=\s*N?'([^']+)'/i)?.[1];
  expect(literal?.replace(/\.0+$/, "")).toBe(time);
}

describe("SQL Server RESTORE LABELONLY", () => {
  const ids = { MediaSetId: other.toUpperCase(), MediaFamilyId: family };
  const identity = { setId: other, familyId: family };

  it.each([
    [{ MediaName: null, MediaSequenceNumber: 7 }, identity],
    [
      { FamilyCount: 1, FamilySequenceNumber: "1" },
      { ...identity, familyCount: 1, sequence: 1 },
    ],
    [{ FamilyCount: "3" }, { ...identity, familyCount: 3 }],
    [{ FamilySequenceNumber: 2 }, { ...identity, sequence: 2 }],
    [
      { FAMILYSEQUENCENUMBER: "2", FamilyCount: 2 },
      { ...identity, familyCount: 2, sequence: 2 },
    ],
    [{ FamilyCount: 1, FamilySequenceNumber: 2 }, undefined],
    [{ FamilyCount: null }, undefined],
    [{ FamilySequenceNumber: 0 }, undefined],
    [{ FamilyCount: true }, undefined],
    [{ FamilySequenceNumber: "1e0" }, undefined],
    [{ FamilyCount: 1.5 }, undefined],
    [{ FamilySequenceNumber: Number.MAX_SAFE_INTEGER + 1 }, undefined],
  ] as const)("reads restore family fields %j while preserving the backup write identity", (fields, expected) => {
    const label = { ...ids, ...fields };
    const result = { columns: Object.keys(label), rows: [Object.values(label)] };
    expect(readRestoreMediaLabel(result)).toEqual(expected);
    expect(readBackupMediaId(result)).toStrictEqual(identity);
  });

  const columns = Object.keys(ids);
  const row = Object.values(ids);
  it.each([
    { truncated: true },
    { has_more: true },
    { execution_error: true as const },
    { rows: [] },
    { rows: [row, row] },
    { columns: [...columns, "MediaName"] },
    { rows: [[...row, null]] },
    { columns: [...columns, "MediaName", "medianame"], rows: [[...row, null, null]] },
    { columns: ["MediaName", "MediaFamilyId"] },
    { rows: [[other, "invalid"]] },
    { rows: [["00000000-0000-0000-0000-000000000000", family]] },
  ])("rejects incomplete or ambiguous label metadata %j", (change) => {
    expect(readRestoreMediaLabel({ columns, rows: [row], ...change })).toBeUndefined();
  });
});

describe("multi-source SQL Server restore planning", () => {
  it("reads point-in-time metadata and distinguishes media and positions", () => {
    expect(read({ ...log2Header, RecoveryModel: "BULK_LOGGED", HasBulkLoggedData: 1, IsCopyOnly: 1 }, secondPath)).toMatchObject({ sourcePath: secondPath, recoveryModel: "BULK_LOGGED", hasBulkLoggedData: true, copyOnly: true });
    expect(second.lastValidRestoreTime).toBeTruthy();
    expect(first.chain?.lastLsn).toBe("90071992547409930030");
    expect(new Set(reversed.map(restoreSetKey)).size).toBe(4);
    expect(restoreSetKey(full)).toBe(restoreSetKey(read(fullHeader, "d:/o'brien/订单.BAK")));
    expect(restoreSetKey(diff)).toBe(restoreSetKey(read(diffHeader, "\\\\NAS\\归档\\差异.BAK")));
    expect(restoreSetKey(full)).not.toBe(restoreSetKey(read({ ...fullHeader, Position: 2 }, fullPath)));
    expect(restoreSetKey(full)).not.toBe(restoreSetKey(read(fullHeader, diffPath)));
  });

  it("orders four independent FILE=1 sets and quotes each device and target", () => {
    const target = local("10:20:30.007");
    const plan = planRestoreSelection(Object.freeze([...reversed]), target);
    expect(plan).toMatchObject({ sets: [full, diff, first, second], error: "", estimated: false, stopAt: target });
    const statements = sql(reversed, target);
    expect(statements).toHaveLength(4);
    const sources = ["DATABASE [订单]]'库] FROM DISK = N'D:\\O''Brien\\订单.bak'", `DATABASE [订单]]'库] FROM DISK = N'${diffPath}'`, `LOG [订单]]'库] FROM DISK = N'${firstPath}'`, `LOG [订单]]'库] FROM DISK = N'${secondPath}'`];
    statements.forEach((statement, index) => {
      expect(statement).toContain(`RESTORE ${sources[index]}`);
      expect(statement).toMatch(/\bFILE\s*=\s*1\b/);
      expect(statement).toMatch(index === 3 ? /\bRECOVERY\b/ : /\bNORECOVERY\b/);
      if (index >= 2) expectLogTime(statement, target);
    });
  });

  it.each([
    ["09:49:59", 1],
    ["09:50:00", 2],
    ["09:55:00", 2],
  ] as const)("uses the shortest verified prefix at %s", (time, count) => {
    const target = local(time);
    const expected = count === 1 ? [full, diff, first] : [full, diff, first, second];
    expect(planRestoreSelection(reversed, target)).toMatchObject({ error: "", estimated: false, sets: expected });
    const statements = sql(reversed, target);
    expect(statements).toHaveLength(expected.length);
    for (const statement of statements.slice(2)) expectLogTime(statement, target);
    expect(statements[statements.length - 1]).toMatch(/\bRECOVERY\b/);
  });

  it.each(["10:50:00", "10:50:01"])("rejects %s at or beyond the last verified time even before backup finish", (time) => rejects(reversed, local(time)));

  it("rejects targets at or before the selected data backup finish and targets without logs", () => {
    const spanningLog = read({ ...log1Header, FirstLSN: fullHeader.LastLSN }, firstPath);
    for (const time of ["08:09:59", "08:10:00"]) rejects([full, spanningLog], local(time));
    for (const time of ["09:09:59", "09:10:00"]) rejects(reversed, local(time));
    rejects([full, diff], local("09:30:00"));
  });

  it("rejects a target within a bulk-logged backup", () => {
    const bulk = read({ ...log2Header, RecoveryModel: "BULK_LOGGED", HasBulkLoggedData: 1 }, secondPath);
    rejects([full, diff, first, bulk], local("10:20:00"));
    expect(planRestoreSelection([full, diff, first, bulk], local("09:40:00"))).toMatchObject({ sets: [full, diff, first], error: "" });
  });

  it("estimates old-server coverage even between backup jobs and rejects times after the last job", () => {
    const { LastValidRestoreTime: _firstTime, ...legacyFirst } = log1Header;
    const { LastValidRestoreTime: _secondTime, ...legacySecond } = log2Header;
    const sets = [full, diff, read(legacyFirst, firstPath), read(legacySecond, secondPath)];
    const target = local("10:20:00");
    expect(planRestoreSelection(sets, target)).toMatchObject({ sets, error: "", estimated: true });
    const statements = sql(sets, target);
    expect(statements).toHaveLength(4);
    for (const statement of statements.slice(2)) expectLogTime(statement, target);
    rejects(sets, local("11:05:01"));
  });

  it.each([
    ["differential base GUID", { DifferentialBaseGUID: other }],
    ["differential base FirstLSN", { DifferentialBaseLSN: "90071992547409930002" }],
  ] as const)("rejects a mismatched %s", (_, change) => rejects([full, read({ ...diffHeader, ...change }, diffPath)]));

  it.each([
    ["one-LSN gap", { FirstLSN: "90071992547409930031" }],
    ["non-advancing interval", { FirstLSN: "90071992547409930021", LastLSN: log1Header.LastLSN }],
    ["backwards interval", { LastLSN: "90071992547409930029" }],
    ["foreign database", { DatabaseName: "foreign" }],
    ["foreign family", { FamilyGUID: other }],
    ["foreign fork", { FirstRecoveryForkID: other, RecoveryForkID: other }],
    ["fork transition", { RecoveryForkID: other }],
    ["damaged set", { IsDamaged: 1 }],
  ] as const)("rejects a %s before producing SQL", (_, change) => rejects([full, diff, first, read({ ...log2Header, ...change }, secondPath)]));

  it("rejects repeated sets and conflicting headers for one canonical media position", () => {
    rejects([full, diff, first, first]);
    rejects([full, diff, first, read(log2Header, "e:/LOGS/Z.TRN")]);
  });

  // Base GUIDs and LSNs from Microsoft's SMO BackupRestore/{Older,Newer}OutOfSequenceSetup.sql.
  it.each([
    {
      sample: "OlderOutOfSequence",
      baseGuid: "A713999E-4089-4AC7-B353-160B09B72632",
      fullFirst: "284000004313500000",
      checkpoint: "289000004658900000",
      fullLast: "289000004659700000",
      diffFirst: "315000007756600000",
      diffLast: "322000000237600000",
      logFirst: "320000000231800000",
      logLast: "322000000252300000",
    },
    {
      sample: "NewerOutOfSequence",
      baseGuid: "F3127A6A-5DBE-46D2-867B-43C3D5693584",
      fullFirst: "153385000004237000000",
      checkpoint: "153385000004237000000",
      fullLast: "153385000004238000000",
      diffFirst: "154152000006482000000",
      diffLast: "154152000006482000000",
      logFirst: "154093000002340000000",
      logLast: "154157000007000000000",
    },
  ])("restores the full, differential and overlapping log from $sample", (row) => {
    const base = read({ ...fullHeader, FirstLSN: row.fullFirst, CheckpointLSN: row.checkpoint, LastLSN: row.fullLast, BackupSetGUID: row.baseGuid }, fullPath);
    const header = { ...diffHeader, FirstLSN: row.diffFirst, LastLSN: row.diffLast, DifferentialBaseGUID: row.baseGuid, DifferentialBaseLSN: row.checkpoint };
    const differential = read(header, diffPath);
    const log = read({ ...log1Header, FirstLSN: row.logFirst, LastLSN: row.logLast }, firstPath);
    expect(planRestoreSelection([log, differential, base])).toMatchObject({ error: "", sets: [base, differential, log] });
    rejects([base, read({ ...header, DifferentialBaseGUID: other }, diffPath)]);
    rejects([base, read({ ...header, DifferentialBaseLSN: row.fullLast }, diffPath)]);
    rejects([base, read({ ...header, FirstLSN: row.fullLast, LastLSN: row.fullLast }, diffPath)]);
  });

  it("uses the full's checkpoint when supplied and keeps the FirstLSN fallback for legacy headers", () => {
    const checkpoint = "90071992547409930007";
    const base = read({ ...fullHeader, CheckpointLSN: checkpoint }, fullPath);
    rejects([base, diff]);
    expect(planRestoreSelection([full, diff]).error).toBe("");
    expect(planRestoreSelection([base, read({ ...diffHeader, DifferentialBaseLSN: checkpoint }, diffPath)]).error).toBe("");
  });

  it("restricts equal LSN endpoints to advancing differentials", () => {
    const emptyFull = read({ ...fullHeader, LastLSN: fullHeader.FirstLSN }, fullPath);
    const emptyLog = read({ ...log1Header, LastLSN: log1Header.FirstLSN }, firstPath);
    expect(emptyFull.chain).toBeUndefined();
    expect(emptyLog.chain).toBeUndefined();
    rejects([emptyFull]);
    rejects([full, diff, emptyLog]);
    rejects([full, read({ ...diffHeader, LastLSN: fullHeader.FirstLSN }, diffPath)]);
  });

  it("uses explicit and legacy copy-only flags before accepting a differential base", () => {
    const { IsCopyOnly: _explicit, ...legacy } = fullHeader;
    // Paired msdb full backup records: 512/528 with is_copy_only=0, 1536/1552 with is_copy_only=1.
    for (const flags of [512, 528]) {
      const base = read({ ...legacy, Flags: flags }, fullPath);
      expect(base.copyOnly).toBe(false);
      expect(planRestoreSelection([base, diff]).error).toBe("");
    }
    for (const fields of [{ Flags: "1536" }, { Flags: 1552, IsCopyOnly: 0 }, { Flags: 512, IsCopyOnly: 1 }]) {
      const base = read({ ...legacy, ...fields }, fullPath);
      expect(base.copyOnly).toBe(true);
      expect(planRestoreSelection([base]).error).toBe("");
      rejects([base, diff]);
    }
  });

  it("keeps consecutive legacy logs after a 10:05 job whose last record could be at 09:59", () => {
    const target = local("10:00:00");
    const early = read({ ...log1Header, LastValidRestoreTime: null }, firstPath);
    const later = read({ ...log2Header, LastValidRestoreTime: null }, secondPath);
    const last = read({ ...log2Header, FirstLSN: log2Header.LastLSN, LastLSN: "90071992547409930050", BackupSetGUID: other, LastValidRestoreTime: null, BackupFinishDate: local("12:05:00") }, "E:\\logs\\last.trn");
    const sets = [full, diff, early, later, last];
    expect(planRestoreSelection(sets, target)).toMatchObject({ error: "", sets, estimated: true, firstPossibleStopIndex: 2 });
    const statements = sql(sets, target);
    expect(statements).toHaveLength(sets.length);
    for (const candidate of statements.slice(2)) {
      expectLogTime(candidate, target);
      expect(candidate).toMatch(/\bRECOVERY\b/);
    }
    for (const candidate of restoreSequenceSql("copy", fullPath, sets, moves, false, { recovery: "NORECOVERY" }, target).slice(2)) {
      expectLogTime(candidate, target);
      expect(candidate).toMatch(/\bNORECOVERY\b/);
    }
    expect(planRestoreSelection([full, diff, early, second, last], target)).toMatchObject({ error: "", sets: [full, diff, early, second], estimated: true, firstPossibleStopIndex: 2 });
    rejects(sets, local("12:05:01"));
    rejects([full, diff, early, read({ ...log2Header, LastValidRestoreTime: target }, secondPath)], target);
  });

  it("keeps an earlier job estimate through the selected end when job finish times are out of LSN order", () => {
    const early = read({ ...log1Header, LastValidRestoreTime: null }, firstPath);
    const later = read({ ...log2Header, LastValidRestoreTime: null, BackupStartDate: local("09:55:00"), BackupFinishDate: local("09:59:00") }, secondPath);
    const sets = [full, diff, early, later];
    expect(planRestoreSelection(sets, local("10:00:00"))).toMatchObject({ sets, estimated: true, error: "", firstPossibleStopIndex: 2 });
    rejects(sets, local("10:05:01"));
  });

  it("checks BULK on every log that could contain the stop, including speculative successors", () => {
    const target = local("10:00:00");
    const early = read({ ...log1Header, LastValidRestoreTime: null }, firstPath);
    for (const bulk of [1, null]) {
      rejects([full, diff, early, read({ ...log2Header, HasBulkLoggedData: bulk, RecoveryModel: "BULK-LOGGED" }, secondPath)], target);
    }
    const priorBulk = read({ ...log1Header, HasBulkLoggedData: 1, RecoveryModel: "BULK-LOGGED", LastValidRestoreTime: local("09:59:00") }, firstPath);
    expect(planRestoreSelection([full, diff, priorBulk, second], target).error).toBe("");
  });

  it("requires a bulk-data bit on a possible stop even when the model at backup time was FULL", () => {
    const target = local("10:00:00");
    const { HasBulkLoggedData: _bit, ...header } = log2Header;
    rejects([full, diff, first, read(header, secondPath)], target);
    rejects([full, diff, first, read({ ...header, Flags: 1 }, secondPath)], target);
    expect(planRestoreSelection([full, diff, first, read({ ...header, Flags: 0 }, secondPath)], target).error).toBe("");
  });

  it("clears a speculative stop when a later exact boundary still equals STOPAT", () => {
    const target = local("10:00:00");
    const early = read({ ...log1Header, LastValidRestoreTime: null, HasBulkLoggedData: 1 }, firstPath);
    const equal = read({ ...log2Header, LastValidRestoreTime: target }, secondPath);
    const last = read({ ...log2Header, FirstLSN: log2Header.LastLSN, LastLSN: "90071992547409930050", BackupSetGUID: other }, "E:\\logs\\last.trn");
    const sets = [full, diff, early, equal, last];
    const plan = planRestoreSelection(sets, target);
    expect(plan).toMatchObject({ sets, error: "" });
    expect(plan.firstPossibleStopIndex).toBeUndefined();
  });

  it("reads numeric and text time zones, including UTC zero and unknown 127", () => {
    for (const zone of [0, -20, 8]) {
      expect(read({ ...log1Header, TimeZone: zone }, firstPath).timeZone).toBe(String(zone));
      expect(read({ ...log1Header, TimeZone: ` ${zone} ` }, firstPath).timeZone).toBe(String(zone));
    }
    expect(read({ ...log1Header, TimeZone: " Pacific Standard Time " }, firstPath).timeZone).toBe("Pacific Standard Time");
    for (const zone of [127, "127", null]) expect(read({ ...log1Header, TimeZone: zone }, firstPath).timeZone).toBeUndefined();
  });

  const deviceHeader = (header: Header, path: string) => ({ result: { columns: Object.keys(header), rows: [Object.values(header)] }, path });
  const history = (rows: (string | number | null)[][]) => ({ columns: ["backup_set_uuid", "time_zone"], rows });

  it("uses backup history by GUID for numeric data-header offsets observed on SQL Server 2025", async () => {
    const devices = [deviceHeader({ ...fullHeader, TimeZone: -64 }, fullPath), deviceHeader({ ...diffHeader, TimeZone: "-32" }, diffPath), deviceHeader({ ...log1Header, TimeZone: 32 }, firstPath), deviceHeader({ ...log2Header, TimeZone: 32 }, secondPath)];
    const requests: string[] = [];
    const sets = await Promise.all(
      devices.map(async ({ result, path }, i) => {
        const guid = [fullHeader.BackupSetGUID, diffHeader.BackupSetGUID][i];
        return (await readRestoreDeviceHeader(result, path, async (statement) => {
          requests.push(statement);
          expect(statement).toContain(`'${guid}'`);
          return history([[guid!.toUpperCase(), 32]]);
        }))![0]!;
      }),
    );
    expect(requests).toHaveLength(2);
    expect(sets.map((set) => set.timeZone)).toEqual(["32", "32", "32", "32"]);
    expect(planRestoreSelection(sets, local("10:20:00"))).toMatchObject({ sets, error: "", estimated: false });
    rejects([{ ...sets[0]!, timeZone: "28" }, ...sets.slice(1)], local("10:20:00"));
  });

  it("keeps a data offset unverified when matching history cannot be established", async () => {
    const { result, path } = deviceHeader({ ...diffHeader, TimeZone: -32 }, diffPath);
    const early = read({ ...log1Header, TimeZone: 32 }, firstPath);
    const guid = diffHeader.BackupSetGUID;
    for (const response of [
      undefined,
      history([]),
      history([[other, 32]]),
      history([[guid, 127]]),
      history([
        [guid, -32],
        [guid, 32],
      ]),
      { ...history([[guid, 32]]), truncated: true },
    ]) {
      const sets = await readRestoreDeviceHeader(result, path, async () => {
        if (!response) throw new Error("The backup history is unavailable");
        return response;
      });
      expect(sets![0]!.timeZone).toBeNull();
      for (const log of [first, early]) {
        expect(planRestoreSelection([full, sets![0]!, log], local("09:40:00"))).toMatchObject({ error: "", estimated: true });
      }
    }
  });

  it("checks time zones only through the covering log and estimates a partially known prefix", () => {
    const base = { ...full, timeZone: "-20" };
    const differential = { ...diff, timeZone: "-20" };
    const early = read({ ...log1Header, TimeZone: -20 }, firstPath);
    const later = read({ ...log2Header, TimeZone: -16 }, secondPath);
    const target = local("09:40:00");
    const prefix = [base, differential, early];
    expect(planRestoreSelection([...prefix, later], target)).toMatchObject({ error: "", sets: prefix, estimated: false });
    expect(planRestoreSelection([...prefix, later], local("10:00:00")).error).toBe("restoreTimeUnconfirmed");
    for (const zone of [127, null]) {
      const unknown = read({ ...log1Header, TimeZone: zone }, firstPath);
      expect(planRestoreSelection([base, differential, unknown, later], target)).toMatchObject({ error: "", estimated: true, sets: [base, differential, unknown] });
    }
  });

  it("accepts a metadata-incomplete tail only as the final strongly identified, verified log", () => {
    const target = local("10:00:00");
    const header = { ...log2Header, HasIncompleteMetaData: 1 };
    for (const tail of [read(header, secondPath), read({ ...log2Header, Flags: 128 }, secondPath)]) {
      const sets = [full, diff, first, tail];
      expect(planRestoreSelection([...sets].reverse(), target)).toMatchObject({ error: "", sets });
      expect(sql(sets)).toHaveLength(4);
    }
    rejects([read({ ...fullHeader, HasIncompleteMetaData: 1 }, fullPath)]);
    rejects([full, read({ ...diffHeader, HasIncompleteMetaData: 1 }, diffPath)]);
    rejects([full, diff, read({ ...log1Header, HasIncompleteMetaData: 1 }, firstPath), second]);
    for (const fields of [{ IsDamaged: 1 }, { Flags: 160 }, { IsDamaged: null }, { BackupSetGUID: null }, { FamilyGUID: null }, { RecoveryForkID: null }, { FirstLSN: null }, { LastLSN: null }, { FirstLSN: "90071992547409930031" }]) {
      rejects([full, diff, first, read({ ...header, ...fields }, secondPath)], target);
    }
  });

  it("requires per-step state checks and GUID identities even for a single-device incomplete tail", () => {
    const tail = read({ ...log2Header, Position: 2, FirstLSN: fullHeader.LastLSN, HasIncompleteMetaData: 1 }, fullPath);
    const target = local("10:00:00");
    rejects([full, tail]);
    expect(planRestoreSelection([full, tail], target)).toMatchObject({ error: "", sets: [full, tail] });
    const { BackupSetGUID: _guid, ...weak } = fullHeader;
    rejects([read(weak, fullPath), tail], target);
  });

  it.each(["2024-02-29T10:20:00Z", "2024-02-29T10:20:00+01:00", "2024-02-29T10:20:00'; SELECT 1;--", "2024-02-30T10:20:00"])("rejects invalid server-local time %s", (target) => {
    // Include March 1 so rolling February 30 forward would otherwise pass the coverage check.
    const later = read({ ...log2Header, BackupStartDate: "2024-03-02T11:00:00", BackupFinishDate: "2024-03-02T11:05:00", LastValidRestoreTime: "2024-03-02T10:50:00" }, secondPath);
    rejects([full, diff, first, later], target);
  });
});
