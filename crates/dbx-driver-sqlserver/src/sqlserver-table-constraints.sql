-- The native and JDBC exporters supply @table_id using their own parameter syntax.
DECLARE @schema sysname, @qualified nvarchar(517);
SELECT @schema = s.name, @qualified = QUOTENAME(s.name) + N'.' + QUOTENAME(t.name)
FROM sys.objects AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id
WHERE t.object_id = @table_id;

SELECT kind, name, definition, restore_state
FROM (
    SELECT 'TABLE' AS kind, OBJECT_NAME(@table_id) AS name, CAST(@schema AS nvarchar(max)) AS definition,
           CAST(NULL AS nvarchar(max)) AS restore_state, 0 AS position
    UNION ALL
    SELECT 'WARNING', NULL, N'-- CHECK and index metadata may be incomplete without VIEW DEFINITION.', NULL, 0
    WHERE @qualified IS NOT NULL AND ISNULL(HAS_PERMS_BY_NAME(@qualified, 'OBJECT', 'VIEW DEFINITION'), 0) = 0
    UNION ALL
    SELECT 'CHECK', cc.name,
           CASE WHEN cc.definition IS NOT NULL THEN N'ALTER TABLE ' + @qualified +
               CASE WHEN cc.is_not_trusted = 1 THEN N' WITH NOCHECK' ELSE N' WITH CHECK' END +
               N' ADD CONSTRAINT ' + QUOTENAME(cc.name) + N' CHECK ' +
               CASE WHEN cc.is_not_for_replication = 1 THEN N'NOT FOR REPLICATION ' ELSE N'' END + cc.definition + N';' END,
           CASE WHEN cc.is_disabled = 1 THEN N'ALTER TABLE ' + @qualified +
               N' NOCHECK CONSTRAINT ' + QUOTENAME(cc.name) + N';' END, 1
    FROM sys.check_constraints AS cc
    WHERE cc.parent_object_id = @table_id
    UNION ALL
    SELECT CASE WHEN i.is_primary_key = 1 THEN 'PRIMARY KEY' WHEN i.is_unique_constraint = 1 THEN 'UNIQUE' ELSE 'INDEX' END,
           COALESCE(kc.name, i.name),
           CASE WHEN i.type IN (1, 2) AND (i.has_filter = 0 OR i.filter_definition IS NOT NULL)
                     AND (kc.name IS NOT NULL OR (i.is_primary_key = 0 AND i.is_unique_constraint = 0)) THEN
               CASE WHEN i.is_primary_key = 1 OR i.is_unique_constraint = 1 THEN
                   N'CONSTRAINT ' + QUOTENAME(kc.name) + CASE WHEN i.is_primary_key = 1 THEN N' PRIMARY KEY ' ELSE N' UNIQUE ' END + i.type_desc COLLATE DATABASE_DEFAULT
               ELSE N'CREATE ' + CASE WHEN i.is_unique = 1 THEN N'UNIQUE ' ELSE N'' END + i.type_desc COLLATE DATABASE_DEFAULT +
                   N' INDEX ' + QUOTENAME(i.name) + N' ON ' + @qualified END +
               N' (' + STUFF((SELECT N', ' + QUOTENAME(c.name) + CASE WHEN ic.is_descending_key = 1 THEN N' DESC' ELSE N' ASC' END
                   FROM sys.index_columns AS ic JOIN sys.columns AS c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                   WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.key_ordinal > 0
                   ORDER BY ic.key_ordinal FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, N'') + N')' +
               COALESCE(N' INCLUDE (' + STUFF((SELECT N', ' + QUOTENAME(c.name)
                   FROM sys.index_columns AS ic JOIN sys.columns AS c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                   WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 1
                   ORDER BY ic.index_column_id FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 2, N'') + N')', N'') +
               CASE WHEN i.has_filter = 0 THEN N'' ELSE N' WHERE ' + i.filter_definition END +
               CASE WHEN i.ignore_dup_key = 1 THEN N' WITH (IGNORE_DUP_KEY = ON)' ELSE N'' END +
               CASE WHEN i.is_primary_key = 0 AND i.is_unique_constraint = 0 THEN N';' ELSE N'' END
           WHEN i.type NOT IN (1, 2) AND i.is_unique = 0 THEN N'-- Omitted unsupported SQL Server index type ' + i.type_desc COLLATE DATABASE_DEFAULT + N'.' END,
           CASE WHEN i.is_disabled = 1 AND i.type IN (1, 2) THEN N'ALTER INDEX ' + QUOTENAME(i.name) + N' ON ' + @qualified + N' DISABLE;' END,
           CASE WHEN i.type = 1 THEN 3 ELSE 2 END
    FROM sys.indexes AS i
    LEFT JOIN sys.key_constraints AS kc ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id
    WHERE i.object_id = @table_id AND i.index_id > 0 AND i.is_hypothetical = 0
) AS catalog
ORDER BY position, name;
