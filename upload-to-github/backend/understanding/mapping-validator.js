'use strict';

/**
 * Validates field mappings, privacy allowlists, and business rules.
 *
 * Security rules:
 * - Private/sensitive fields are ALWAYS excluded from public visibility by default.
 * - Never allow silent substitution of internal cost/wholesale price as customer selling price.
 * - Rules use strictly typed operators — NEVER executable SQL or JS strings.
 */

const PRIVATE_FIELD_PATTERNS = [
  /(?:^|_)(pass|password|passwd|pwd|secret|token|api_?key|auth|credential|salt|hash)(?:$|_)/i,
  /(?:^|_)(cost|purchase_?cost|buy_?price|unit_?cost|supplier_?cost|wholesale|dealer_?price|margin|profit|cogs)(?:$|_)/i,
  /(?:^|_)(ssn|aadhaar|pan_?no|passport|salary|payroll|wage|employee_?id|bank|iban|card_?no|cvv)(?:$|_)/i,
  /(?:^|_)(internal_?note|private_?note|admin_?note|audit_?log|ip_?address|session_?id)(?:$|_)/i
];

const PRIVATE_SEMANTIC_ROLES = new Set([
  'purchase_cost',
  'wholesale_price',
  'internal_note',
  'credential',
  'private_customer_field'
]);

const ALLOWED_RULE_OPERATORS = new Set([
  'use_field_as',
  'exclude_when_equals',
  'require_field_gt',
  'require_field_true',
  'use_field_when_true',
  'price_unit_scale',
  'hide_field',
  'use_relation_for'
]);

function isSensitiveFieldName(fieldName) {
  const name = String(fieldName || '').trim();
  if (!name) return false;
  return PRIVATE_FIELD_PATTERNS.some(re => re.test(name));
}

function validateFieldMappings(mappings = [], { allowExplicitPublicOverride = false } = {}) {
  const errors = [];
  const warnings = [];
  const approvedPublicFields = [];
  const privateFields = [];

  for (const m of mappings) {
    if (!m || !m.sourceField) {
      errors.push('Mapping entry is missing sourceField.');
      continue;
    }
    const sensitive = isSensitiveFieldName(m.sourceField) || PRIVATE_SEMANTIC_ROLES.has(m.semanticRole);
    const wantsPublic = m.visibility === 'public' && m.confirmed !== false;

    if (sensitive && wantsPublic && !allowExplicitPublicOverride) {
      errors.push(`Field "${m.sourceField}" (${m.semanticRole || 'sensitive'}) is private by default and cannot be exposed publicly.`);
      privateFields.push(m.sourceField);
      continue;
    }

    if (m.semanticRole === 'selling_price' && isSensitiveFieldName(m.sourceField)) {
      errors.push(`Refusing to map internal cost/wholesale field "${m.sourceField}" as customer-facing selling_price.`);
      continue;
    }

    if (m.confidence === 'low' && m.confirmed !== true && wantsPublic) {
      warnings.push(`Low-confidence mapping "${m.sourceField}" → "${m.semanticRole}" requires owner confirmation before publishing.`);
      continue;
    }

    if (wantsPublic && m.semanticRole && m.semanticRole !== 'unknown') {
      approvedPublicFields.push(m.sourceField);
    } else if (sensitive || m.visibility === 'private') {
      privateFields.push(m.sourceField);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    approvedPublicFields: [...new Set(approvedPublicFields)],
    privateFields: [...new Set(privateFields)]
  };
}

function validateBusinessRule(rule) {
  if (!rule || typeof rule !== 'object') {
    return { ok: false, error: 'Rule must be a structured object.' };
  }
  if (!ALLOWED_RULE_OPERATORS.has(rule.operator)) {
    return { ok: false, error: `Unsupported rule operator "${rule.operator}".` };
  }
  const safeIdent = /^[a-zA-Z_][a-zA-Z0-9_.\s-]{0,63}$/;
  if (rule.field && !safeIdent.test(String(rule.field))) {
    return { ok: false, error: `Invalid field reference "${rule.field}".` };
  }
  if (rule.secondaryField && !safeIdent.test(String(rule.secondaryField))) {
    return { ok: false, error: `Invalid secondary field reference "${rule.secondaryField}".` };
  }
  return { ok: true };
}

module.exports = {
  isSensitiveFieldName,
  validateFieldMappings,
  validateBusinessRule,
  PRIVATE_SEMANTIC_ROLES,
  ALLOWED_RULE_OPERATORS
};
