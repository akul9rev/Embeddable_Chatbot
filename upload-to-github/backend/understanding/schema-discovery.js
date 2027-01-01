'use strict';

/**
 * Bounded, strictly read-only Database & Dataset Schema Discovery.
 *
 * For PostgreSQL / Supabase:
 * - Reads ONLY approved metadata (`information_schema`, `pg_class.reltuples`, comments, FKs, indexes).
 * - NEVER performs full table scans (`SELECT *`).
 * - NEVER creates/alters tables, policies, or indexes.
 * - Optional sample rows require explicit owner flag (`allowSamples: true`) and cap at 3 rows.
 */

const { Pool } = require('pg');
const { mapTableColumns, inspectSampleValues } = require('./field-mapper');

const MAX_TABLES = 25;
const MAX_COLUMNS_PER_TABLE = 60;
const SAFE_SCHEMA_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

function inferSchemaFromRecords(records = [], entityName = 'items') {
  const rows = Array.isArray(records) ? records.slice(0, 50) : [];
  if (!rows.length) {
    return {
      name: entityName,
      kind: 'dataset',
      approxRows: 0,
      columns: [],
      mappings: [],
      primaryKeys: [],
      foreignKeys: []
    };
  }
  const colNames = [...new Set(rows.flatMap(r => (r && typeof r === 'object' ? Object.keys(r) : [])))].slice(0, MAX_COLUMNS_PER_TABLE);
  const columns = colNames.map(name => {
    const samples = rows.map(r => r?.[name]).filter(v => v !== undefined && v !== null && v !== '').slice(0, 8);
    const info = inspectSampleValues(samples);
    return {
      name,
      dataType: info.inferredType,
      nullable: rows.some(r => r?.[name] === null || r?.[name] === undefined || r?.[name] === ''),
      samples
    };
  });
  return {
    name: entityName,
    kind: 'dataset',
    approxRows: records.length,
    columns,
    mappings: mapTableColumns(columns, entityName),
    primaryKeys: colNames.filter(n => /^(id|sku|order_?id|product_?id|variant_?id)$/i.test(n)),
    foreignKeys: []
  };
}

async function discoverPostgresSchema({ connectionString, connectionStringEnv, schemas = ['public'], approvedTables = null, allowSamples = false, ssl, _queryFn } = {}) {
  const dsn = (connectionStringEnv && process.env[connectionStringEnv]) || connectionString || '';
  if (!dsn && typeof _queryFn !== 'function') {
    throw new Error('PostgreSQL connection string (or connectionStringEnv) is required for schema discovery.');
  }

  const safeSchemas = (Array.isArray(schemas) ? schemas : ['public'])
    .map(s => String(s).trim())
    .filter(s => SAFE_SCHEMA_RE.test(s));
  if (!safeSchemas.length) throw new Error('At least one valid schema name is required.');

  let pool = null;
  let client = null;
  const runQuery = async (sql, params = []) => {
    if (typeof _queryFn === 'function') return _queryFn(sql, params);
    return (await client.query(sql, params)).rows;
  };

  try {
    if (typeof _queryFn !== 'function') {
      const isLocal = /^postgres(ql)?:\/\/[^@]*@?(localhost|127\.0\.0\.1)\b/i.test(dsn);
      const rejectUnauthorized = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false' ? false : true;
      pool = new Pool({
        connectionString: dsn,
        ssl: ssl === false || isLocal ? false : { rejectUnauthorized },
        max: 2,
        connectionTimeoutMillis: 5000
      });
      client = await pool.connect();
      await client.query('BEGIN READ ONLY');
    }

    const start = Date.now();
    // 1. Approved tables/views + approximate row counts (metadata only, zero full-table scan!)
    const tablesRows = await runQuery(
      `SELECT t.table_schema, t.table_name, t.table_type,
              COALESCE(c.reltuples, 0)::bigint AS approx_rows,
              obj_description(c.oid) AS table_comment
       FROM information_schema.tables t
       LEFT JOIN pg_namespace n ON n.nspname = t.table_schema
       LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name
       WHERE t.table_schema = ANY($1::text[])
         AND t.table_type IN ('BASE TABLE', 'VIEW')
       ORDER BY t.table_schema, t.table_name
       LIMIT $2`,
      [safeSchemas, MAX_TABLES]
    );

    const allowSet = Array.isArray(approvedTables) && approvedTables.length > 0
      ? new Set(approvedTables.map(String))
      : null;

    const selectedTables = tablesRows.filter(r => !allowSet || allowSet.has(r.table_name));
    const tableNames = selectedTables.map(r => r.table_name);

    // 2. Columns + data types + nullability
    const colRows = tableNames.length
      ? await runQuery(
          `SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable,
                  col_description(pgc.oid, c.ordinal_position) AS column_comment
           FROM information_schema.columns c
           LEFT JOIN pg_namespace n ON n.nspname = c.table_schema
           LEFT JOIN pg_class pgc ON pgc.relnamespace = n.oid AND pgc.relname = c.table_name
           WHERE c.table_schema = ANY($1::text[]) AND c.table_name = ANY($2::text[])
           ORDER BY c.table_name, c.ordinal_position`,
          [safeSchemas, tableNames]
        )
      : [];

    // 3. Primary keys & Foreign keys
    const fkRows = tableNames.length
      ? await runQuery(
          `SELECT tc.table_name, tc.constraint_type, kcu.column_name,
                  ccu.table_name AS foreign_table_name, ccu.column_name AS foreign_column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
           LEFT JOIN information_schema.constraint_column_usage ccu
             ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
           WHERE tc.table_schema = ANY($1::text[])
             AND tc.table_name = ANY($2::text[])
             AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')`,
          [safeSchemas, tableNames]
        )
      : [];

    const tables = selectedTables.map(t => {
      const cols = colRows
        .filter(c => c.table_name === t.table_name)
        .slice(0, MAX_COLUMNS_PER_TABLE)
        .map(c => ({
          name: c.column_name,
          dataType: c.data_type,
          nullable: c.is_nullable === 'YES',
          comment: c.column_comment || '',
          samples: []
        }));
      const pks = fkRows.filter(f => f.table_name === t.table_name && f.constraint_type === 'PRIMARY KEY').map(f => f.column_name);
      const fks = fkRows
        .filter(f => f.table_name === t.table_name && f.constraint_type === 'FOREIGN KEY' && f.foreign_table_name)
        .map(f => ({
          column: f.column_name,
          referencesTable: f.foreign_table_name,
          referencesColumn: f.foreign_column_name
        }));
      return {
        schema: t.table_schema,
        name: t.table_name,
        kind: t.table_type === 'VIEW' ? 'view' : 'table',
        comment: t.table_comment || '',
        approxRows: Number(t.approx_rows) || 0,
        columns: cols,
        mappings: mapTableColumns(cols, t.table_name),
        primaryKeys: [...new Set(pks)],
        foreignKeys: fks
      };
    });

    if (client) await client.query('COMMIT');

    return {
      ok: true,
      engine: 'postgres',
      discoveryMs: Date.now() - start,
      metadataOnly: !allowSamples,
      tables,
      relationships: tables.flatMap(t =>
        t.foreignKeys.map(fk => ({
          fromTable: t.name,
          fromColumn: fk.column,
          toTable: fk.referencesTable,
          toColumn: fk.referencesColumn,
          cardinality: 'many-to-one',
          approved: false
        }))
      )
    };
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (client) client.release();
    if (pool) await pool.end().catch(() => {});
  }
}

function suggestRecommendedIndexes(schema = {}) {
  const recommendations = [];
  const tables = Array.isArray(schema.tables) ? schema.tables : [];
  for (const t of tables) {
    if (t.kind === 'view') continue;
    const approx = Number(t.approxRows) || 0;
    if (approx > 0 && approx < 1000) continue;
    const safeTable = String(t.name || '').replace(/[^a-zA-Z0-9_]/g, '');
    if (!safeTable) continue;
    for (const m of t.mappings || []) {
      if (m.visibility !== 'public') continue;
      const safeCol = String(m.sourceField || '').replace(/[^a-zA-Z0-9_]/g, '');
      if (!safeCol) continue;
      if (['sku', 'selling_price', 'category', 'brand', 'available_stock'].includes(m.semanticRole)) {
        recommendations.push({
          table: safeTable,
          column: safeCol,
          role: m.semanticRole,
          reason: `Speeds up frequent ${m.semanticRole.replace(/_/g, ' ')} filtering and sorting on ~${approx || 'large'} rows.`,
          suggestedSql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${safeTable}_${safeCol} ON "${safeTable}" ("${safeCol}");`
        });
      }
    }
  }
  return recommendations;
}

module.exports = {
  inferSchemaFromRecords,
  discoverPostgresSchema,
  suggestRecommendedIndexes,
  MAX_TABLES,
  MAX_COLUMNS_PER_TABLE
};
