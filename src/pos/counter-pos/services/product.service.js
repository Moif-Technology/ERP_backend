import { pool } from '../../../config/db.js';
import * as productRepo from '../repositories/product.repository.js';

/**
 * Superadmin POS toggle "Sell only transferred stock" (pos.transfer_stock_only).
 * Off — the default, also when the flag is absent — means every company product
 * sells at every counter; on means only what was transferred into the branch.
 */
export const sellsWholeCatalog = (access) => access?.features?.['pos.transfer_stock_only'] !== true;

/**
 * Lookup a single product by barcode (or product_code) for the logged-in counter's
 * company + branch. Returns a POS-ready shape.
 */
export async function searchByBarcode(authStaff, barcode, access) {
  const term = String(barcode || '').trim();
  if (!term) {
    const err = new Error('barcode is required');
    err.status = 400;
    throw err;
  }

  const companyId = Number(authStaff.company_id);
  const branchId  = Number(authStaff.branch_id);

  const catalogAll = sellsWholeCatalog(access);

  // Try barcode first, fall back to product_code
  let p = await productRepo.searchProduct(pool, companyId, branchId, { barcode: term, catalogAll });
  if (!p) {
    p = await productRepo.searchProduct(pool, companyId, branchId, { productCode: term, catalogAll });
  }

  if (!p) {
    const err = new Error(`Product not found: ${term}`);
    err.status = 404;
    throw err;
  }

  return mapPosProduct(p, term);
}

function mapPosProduct(p, fallbackBarcode = '') {
  const inv = p.inventory;
  return {
    productId:   p.productId,
    productCode: p.productCode,
    barcode:     p.barcode ?? fallbackBarcode,
    description: p.productName,
    descriptionArabic: p.descriptionArabic ?? null,
    shortName:   p.shortName ?? null,
    unitName:    p.unitName  ?? null,
    groupId:     p.groupId   ?? null,
    subgroupId:  p.subgroupId ?? null,
    unitPrice:   inv.unitPrice,
    vatPer:      inv.outputTax1Rate,
    qtyOnHand:   inv.qtyOnHand,
    // NON INVENTORY items never move stock — the till skips the low-stock warning for them.
    trackStock:  String(p.stockType ?? '').trim().toUpperCase().replace(/-/g, ' ') !== 'NON INVENTORY',
    minPrice:    inv.minimumRetailPrice,
    maxPrice:    inv.maximumRetailPrice,
  };
}

export async function lookupProducts(authStaff, { q, maxPrice, groupId }, access) {
  const companyId = Number(authStaff.company_id);
  const branchId  = Number(authStaff.branch_id);
  const products  = await productRepo.lookupProducts(pool, companyId, branchId, {
    q, maxPrice, groupId, catalogAll: sellsWholeCatalog(access),
  });
  return products.map(p => mapPosProduct(p));
}


/** Full product list for the terminal's offline cache (same shape as search/lookup). */
export async function productSnapshot(authStaff, access) {
  const companyId = Number(authStaff.company_id);
  const branchId  = Number(authStaff.branch_id);
  const products  = await productRepo.listAllProducts(pool, companyId, branchId, sellsWholeCatalog(access));
  return products.map(p => mapPosProduct(p));
}
