DECLARE @id int, @system int, @qualified nvarchar(517);
SELECT @id = t.user_type_id, @system = t.system_type_id, @qualified = QUOTENAME(s.name) + N'.' + QUOTENAME(t.name)
FROM sys.types t JOIN sys.schemas s ON s.schema_id = t.schema_id
WHERE s.name = @P1 AND t.name = @P2 AND t.is_user_defined = 1;

IF @system = 243
BEGIN
    -- SQL Server 2005 has alias and assembly types but cannot bind sys.table_types.
    EXEC sys.sp_executesql N'
        SELECT N''Table type '' + @qualified + N''. Complete table type DDL is unavailable.'' AS property, CAST(NULL AS nvarchar(max)) AS ddl, 0 AS ordinal
        UNION ALL
        SELECT N''Column '' + CONVERT(nvarchar(6), c.column_id) + N'' '' + QUOTENAME(c.name) + N'' '' + QUOTENAME(s.name) + N''.'' + QUOTENAME(ct.name)
            + N'' (max_length bytes '' + CONVERT(nvarchar(6), c.max_length) + N'', precision '' + CONVERT(nvarchar(3), c.precision)
            + N'', scale '' + CONVERT(nvarchar(3), c.scale) + N'')'' + CASE WHEN c.is_nullable = 1 THEN N'' NULL'' ELSE N'' NOT NULL'' END
            + CASE WHEN c.is_identity = 1 THEN N'' IDENTITY'' ELSE N'''' END + CASE WHEN c.is_computed = 1 THEN N'' COMPUTED'' ELSE N'''' END,
            NULL, c.column_id
        FROM sys.table_types tt JOIN sys.columns c ON c.object_id = tt.type_table_object_id
        JOIN sys.types ct ON ct.user_type_id = c.user_type_id JOIN sys.schemas s ON s.schema_id = ct.schema_id
        WHERE tt.user_type_id = @id ORDER BY ordinal', N'@id int, @qualified nvarchar(517)', @id, @qualified;
END
ELSE
BEGIN
    SELECT CASE WHEN t.is_assembly_type = 1 THEN N'Assembly type ' + @qualified
                + N', assembly ID ' + COALESCE(CONVERT(nvarchar(12), at.assembly_id), N'unknown')
                + N', class ' + COALESCE(at.assembly_class, N'unknown')
            ELSE N'Alias type ' + @qualified + N' from ' + COALESCE(decl.base_type, b.name, N'unknown') + decl.nullability
                + COALESCE(N', collation ' + t.collation_name, N'')
                + CASE WHEN t.default_object_id <> 0 THEN N', bound default ID ' + CONVERT(nvarchar(12), t.default_object_id) ELSE N'' END
                + CASE WHEN t.rule_object_id <> 0 THEN N', bound rule ID ' + CONVERT(nvarchar(12), t.rule_object_id) ELSE N'' END END AS property,
        CASE WHEN t.is_assembly_type = 1 THEN N'CREATE TYPE ' + @qualified + N' EXTERNAL NAME ' + QUOTENAME(a.name) + N'.' + QUOTENAME(at.assembly_class) + N';'
             WHEN t.default_object_id = 0 AND t.rule_object_id = 0 AND (t.collation_name IS NULL OR t.collation_name = CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation')))
             THEN N'CREATE TYPE ' + @qualified + N' FROM ' + decl.base_type + decl.nullability + N';' END AS ddl
    FROM sys.types t
    LEFT JOIN sys.types b ON b.user_type_id = t.system_type_id AND b.is_user_defined = 0
    LEFT JOIN sys.assembly_types at ON at.user_type_id = t.user_type_id
    LEFT JOIN sys.assemblies a ON a.assembly_id = at.assembly_id
    CROSS APPLY (SELECT CASE
        WHEN b.name IN ('char','varchar','nchar','nvarchar','binary','varbinary') THEN b.name + N'(' +
            CASE WHEN t.max_length = -1 THEN N'max' ELSE CONVERT(nvarchar(6), t.max_length / CASE WHEN b.name IN ('nchar','nvarchar') THEN 2 ELSE 1 END) END + N')'
        WHEN b.name IN ('numeric','decimal') THEN b.name + N'(' + CONVERT(nvarchar(3), t.precision) + N',' + CONVERT(nvarchar(3), t.scale) + N')'
        WHEN b.name IN ('time','datetime2','datetimeoffset') THEN b.name + N'(' + CONVERT(nvarchar(3), t.scale) + N')'
        WHEN b.name = 'float' THEN b.name + N'(' + CONVERT(nvarchar(3), t.precision) + N')'
        WHEN b.name IN ('bigint','bit','date','datetime','int','money','real','smalldatetime','smallint','smallmoney','sql_variant','tinyint','uniqueidentifier','text','ntext','image') THEN b.name
        END AS base_type, CASE WHEN t.is_nullable = 1 THEN N' NULL' ELSE N' NOT NULL' END AS nullability) decl
    WHERE t.user_type_id = @id;
END
