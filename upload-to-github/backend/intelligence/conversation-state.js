'use strict';

/**
 * Bounded structured conversation memory per (configId, sessionId).
 *
 * Guarantees:
 * - Zero cross-business state leakage.
 * - Automatic clearing of customer-specific context when verified identity changes/expires.
 * - Clear disambiguation when user says "this one" / "it" after multiple products were returned.
 */

const MAX_RECORDS_IN_STATE = 8;
const MAX_QUOTATION_ITEMS = 100;

function createEmptyState(configId) {
  return {
    configId: String(configId || 'default'),
    intent: null,
    capability: null,
    connectorId: null,
    category: null,
    excludeCategory: [],
    excludeKeywords: [],
    dietary: null,
    color: null,
    size: null,
    minPrice: null,
    maxPrice: null,
    maxPriceInclusive: true,
    inStockOnly: false,
    sortBy: null,
    date: null,
    selectedProduct: null,
    lastRecords: [],
    lastSource: null,
    preferredLanguage: 'en',
    pendingClarification: null,
    quotationState: null,
    quotationCleared: false,
    verifiedCustomerId: null,
    updatedAt: Date.now()
  };
}

function getSafeState(session, configId, verifiedCustomerId = null) {
  let state = session?.conversationState || session?.lastQueryState || null;
  if (!state || state.configId !== String(configId || 'default')) {
    state = createEmptyState(configId);
  }
  const currentCid = verifiedCustomerId ? String(verifiedCustomerId) : null;
  // Clear customer-specific state whenever authentication identity changes or expires!
  if (state.verifiedCustomerId && state.verifiedCustomerId !== currentCid) {
    state = createEmptyState(configId);
  }
  state.verifiedCustomerId = currentCid;
  return state;
}

function applyStateUpdate(session, patch = {}, configId, verifiedCustomerId = null) {
  const prev = getSafeState(session, configId, verifiedCustomerId);
  const nextRecords = Array.isArray(patch.lastRecords)
    ? patch.lastRecords.slice(0, MAX_RECORDS_IN_STATE)
    : prev.lastRecords;

  const selectedProduct = patch.selectedProduct !== undefined
    ? patch.selectedProduct
    : (nextRecords.length === 1 ? nextRecords[0] : (patch.clearSelected ? null : prev.selectedProduct));

  const quotationState = patch.quotationState !== undefined
    ? (patch.quotationState && Array.isArray(patch.quotationState.items)
        ? {
            items: patch.quotationState.items.slice(0, MAX_QUOTATION_ITEMS).map(it => ({
              key: String(it.key || ''),
              sku: it.sku ? String(it.sku) : null,
              name: String(it.name || ''),
              quantity: Math.max(1, Number(it.quantity) || 1),
              ...(it.unit ? { unit: String(it.unit) } : {})
            })),
            configId: String(configId || prev.configId || 'default'),
            updatedAt: Date.now()
          }
        : null)
    : (prev.quotationState && prev.quotationState.configId === String(configId || prev.configId || 'default')
        ? prev.quotationState
        : null);

  const quotationCleared = patch.quotationCleared !== undefined
    ? Boolean(patch.quotationCleared)
    : (quotationState && Array.isArray(quotationState.items) && quotationState.items.length > 0 ? false : Boolean(prev.quotationCleared));

  const next = {
    ...prev,
    ...patch,
    configId: String(configId || prev.configId || 'default'),
    lastRecords: nextRecords,
    selectedProduct,
    quotationState,
    quotationCleared,
    verifiedCustomerId: verifiedCustomerId ? String(verifiedCustomerId) : null,
    updatedAt: Date.now()
  };

  if (session) {
    session.conversationState = next;
    // Maintain backward compatibility with existing session.lastQueryState references
    session.lastQueryState = next;
  }
  return next;
}

function resolveReferencedProduct(state, mentioned = []) {
  if (mentioned.length === 1) {
    return { status: 'single', item: mentioned[0] };
  }
  if (mentioned.length > 1) {
    return { status: 'ambiguous', candidates: mentioned };
  }
  if (state?.selectedProduct) {
    return { status: 'single', item: { rec: state.selectedProduct, connectorId: state.connectorId } };
  }
  if (Array.isArray(state?.lastRecords) && state.lastRecords.length === 1) {
    return { status: 'single', item: { rec: state.lastRecords[0], connectorId: state.connectorId } };
  }
  if (Array.isArray(state?.lastRecords) && state.lastRecords.length > 1) {
    return { status: 'ambiguous', candidates: state.lastRecords.map(rec => ({ rec, connectorId: state.connectorId })) };
  }
  return { status: 'none', candidates: [] };
}

function summarizeStateForPrompt(state) {
  if (!state) return '';
  const bits = [];
  if (state.category) bits.push(`category=${state.category}`);
  if (state.dietary) bits.push(`dietary=${state.dietary}`);
  if (state.minPrice != null) bits.push(`minPrice=${state.minPrice}`);
  if (state.maxPrice != null) bits.push(`maxPrice=${state.maxPrice}`);
  if (state.inStockOnly) bits.push('inStockOnly=true');
  if (state.selectedProduct?.name) bits.push(`selected="${state.selectedProduct.name}"`);
  return bits.join(', ');
}

module.exports = {
  MAX_QUOTATION_ITEMS,
  createEmptyState,
  getSafeState,
  applyStateUpdate,
  resolveReferencedProduct,
  summarizeStateForPrompt
};
