'use strict';

const crypto = require('node:crypto');
const { suggestFieldMapping } = require('./field-mapper');

/**
 * Schema Change Detection & Fingerprinting.
 *
 * When a business database changes (renamed/removed price column, dropped table,
 * new column added):
 * - Detects exact diffs against the last-known-good snapshot.
 * - Flags broken mappings WITHOUT silently remapping selling price to cost price.
 * - NEVER auto-expands public access to newly added columns.
 */

function fingerprintSchema(tables = []) {
  const canonical = tables
    .map(t => ({
      name: t.name,
      columns: (t.columns || []).map(c => `${c.name}:${c.dataType || ''}`).sort()
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16);
}

function detectSchemaChanges(previousTables = [], currentTables = [], existingMappings = []) {
  const prevMap = new Map(previousTables.map(t => [t.name, t]));
  const currMap = new Map(currentTables.map(t => [t.name, t]));
  const issues = [];
  const addedTables = [];
  const removedTables = [];
  const addedColumns = [];
  const removedColumns = [];
  const suggestions = [];

  for (const [name] of currMap) {
    if (!prevMap.has(name)) addedTables.push(name);
  }
  for (const [name] of prevMap) {
    if (!currMap.has(name)) {
      removedTables.push(name);
      issues.push({ severity: 'high', table: name, message: `Previously approved table "${name}" is no longer available.` });
    }
  }

  for (const [tName, currTable] of currMap) {
    const prevTable = prevMap.get(tName);
    if (!prevTable) continue;
    const prevCols = new Set((prevTable.columns || []).map(c => c.name));
    const currCols = new Set((currTable.columns || []).map(c => c.name));

    for (const c of currCols) {
      if (!prevCols.has(c)) {
        addedColumns.push({ table: tName, column: c, access: 'excluded_by_default' });
      }
    }

    for (const c of prevCols) {
      if (!currCols.has(c)) {
        removedColumns.push({ table: tName, column: c });
        const affected = existingMappings.filter(m => (!m.tableName || m.tableName === tName) && m.sourceField === c);
        if (affected.length) {
          issues.push({
            severity: 'high',
            table: tName,
            column: c,
            semanticRole: affected[0].semanticRole,
            message: `Mapped column "${tName}.${c}" (${affected[0].semanticRole}) disappeared — disabled until owner confirms replacement.`
          });
          // Suggest safe non-private replacement if a newly added column matches the same role!
          for (const added of [...currCols].filter(nc => !prevCols.has(nc))) {
            const candidate = suggestFieldMapping(added, { tableName: tName });
            if (candidate.semanticRole === affected[0].semanticRole && candidate.visibility === 'public') {
              suggestions.push({
                table: tName,
                oldColumn: c,
                suggestedColumn: added,
                semanticRole: candidate.semanticRole,
                requiresOwnerApproval: true
              });
            }
          }
        }
      }
    }
  }

  const changed = addedTables.length > 0 || removedTables.length > 0 || addedColumns.length > 0 || removedColumns.length > 0;
  return {
    changed,
    previousFingerprint: fingerprintSchema(previousTables),
    currentFingerprint: fingerprintSchema(currentTables),
    addedTables,
    removedTables,
    addedColumns,
    removedColumns,
    issues,
    suggestions
  };
}

module.exports = { fingerprintSchema, detectSchemaChanges };
