/**
 * Counter-POS product lookups.
 */
import { ensureInventoryRow } from '../../../backoffice/repositories/stockTransfer.repository.js';

// Net price the till rebuilds the shelf price from (round(net × (1 + VAT))). unit_price is stored at
// company decimals, which misses the shelf price ~5% of the time (0.31 → 0.30 → 0.32), so send the
// unrounded net of price_with_vat instead — every till version then lands on the exact shelf price.
function tillUnitPrice(row) {
  const net = row.unit_price != null ? Number(row.unit_price) : 0;
  const gross = Number(row.price_with_vat);
  const rate = Number(row.output_tax_1_rate);
  if (!(gross > 0) || !(rate > 0)) return net;
  return gross / (1 + rate / 100);
}

function mapProduct(row) {
  return {
    productId:   Number(row.product_id),
    productCode: row.product_code,
    barcode:     row.barcode ?? null,
    productName: row.product_name,
    descriptionArabic: row.description_arabic ?? null,
    shortName:   row.short_name ?? null,
    unitName:    row.unit_name  ?? null,
    groupId:     row.group_id   != null ? Number(row.group_id)   : null,
    subgroupId:  row.subgroup_id != null ? Number(row.subgroup_id) : null,
    stockType:   row.stock_type ?? null,
    inventory: {
      unitPrice:           tillUnitPrice(row),
      minimumRetailPrice:  row.minimum_retail_price  != null ? Number(row.minimum_retail_price)  : 0,
      maximumRetailPrice:  row.maximum_retail_price  != null ? Number(row.maximum_retail_price)  : 0,
      qtyOnHand:           row.qty_on_hand           != null ? Number(row.qty_on_hand)           : 0,
      outputTax1Rate:      row.output_tax_1_rate      != null ? Number(row.output_tax_1_rate)      : 0,
    },
  };
}

const PRODUCT_COLS = `m.product_id, m.product_code, m.barcode, m.product_name, m.short_name,
            m.description_arabic, m.unit_name, m.group_id, m.subgroup_id, m.stock_type`;

/**
 * Products the till may sell — a subquery on $1 = companyId, $2 = branchId.
 * Default: only products stocked at this branch (a product_inventory row here,
 * i.e. transferred in). catalogAll (superadmin "Sell only transferred stock" off):
 * every active company product; one never stocked here takes the main store's
 * price (location_type STORE, else the lowest branch) with qty 0, so the till
 * shows its zero-stock popup. A branch row switched INACTIVE still hides it.
 * location_type is read via to_jsonb: older databases lack it (migration 134).
 */
function sellableProducts(catalogAll) {
  if (!catalogAll) {
    return `SELECT ${PRODUCT_COLS},
            i.unit_price, i.minimum_retail_price, i.maximum_retail_price,
            i.qty_on_hand, i.output_tax_1_rate, i.price_with_vat
     FROM core.product_master m
     INNER JOIN core.product_inventory i
       ON m.company_id = i.company_id AND m.product_id = i.product_id
     WHERE m.company_id = $1
       AND i.branch_id  = $2
       AND m.record_status = 'ACTIVE'
       AND i.record_status = 'ACTIVE'`;
  }
  return `SELECT ${PRODUCT_COLS},
            COALESCE(i.unit_price, w.unit_price)                     AS unit_price,
            COALESCE(i.minimum_retail_price, w.minimum_retail_price) AS minimum_retail_price,
            COALESCE(i.maximum_retail_price, w.maximum_retail_price) AS maximum_retail_price,
            COALESCE(i.qty_on_hand, 0)                               AS qty_on_hand,
            COALESCE(i.output_tax_1_rate, w.output_tax_1_rate)       AS output_tax_1_rate,
            CASE WHEN i.product_id IS NULL THEN w.price_with_vat ELSE i.price_with_vat END AS price_with_vat
     FROM core.product_master m
     LEFT JOIN core.product_inventory i
       ON i.company_id = m.company_id AND i.product_id = m.product_id AND i.branch_id = $2
     LEFT JOIN LATERAL (
       SELECT s.unit_price, s.minimum_retail_price, s.maximum_retail_price, s.output_tax_1_rate, s.price_with_vat
       FROM core.product_inventory s
       JOIN core.branch_master b ON b.company_id = s.company_id AND b.branch_id = s.branch_id
       WHERE i.product_id IS NULL
         AND s.company_id = m.company_id AND s.product_id = m.product_id
         AND s.record_status = 'ACTIVE'
       ORDER BY ((to_jsonb(b) ->> 'location_type') = 'STORE') DESC NULLS LAST, s.branch_id
       LIMIT 1
     ) w ON TRUE
     WHERE m.company_id = $1
       AND m.record_status = 'ACTIVE'
       AND (i.record_status = 'ACTIVE' OR (i.product_id IS NULL AND w.unit_price IS NOT NULL))`;
}

export async function searchProduct(pool, companyId, branchId, { barcode = null, productCode = null, catalogAll = false }) {
  const params = [companyId, branchId];
  let filterSql = '';

  if (barcode != null && String(barcode).trim() !== '') {
    params.push(String(barcode).trim());
    filterSql = `AND p.barcode = $${params.length}`;
  } else if (productCode != null && String(productCode).trim() !== '') {
    params.push(String(productCode).trim().toLowerCase());
    filterSql = `AND LOWER(p.product_code) = $${params.length}`;
  }

  const { rows } = await pool.query(
    `SELECT * FROM (${sellableProducts(catalogAll)}) p
     WHERE TRUE ${filterSql}
     LIMIT 1`,
    params,
  );

  return rows.length > 0 ? mapProduct(rows[0]) : null;
}

export async function lookupProducts(pool, companyId, branchId, { q = '', maxPrice = null, groupId = null, catalogAll = false }) {
  const term = String(q).trim();
  const params = [companyId, branchId];
  const conditions = [];

  if (term) {
    params.push(`%${term.toLowerCase()}%`);
    conditions.push(
      `(LOWER(p.product_name) LIKE $${params.length}
        OR LOWER(p.short_name)  LIKE $${params.length}
        OR LOWER(p.product_code) LIKE $${params.length}
        OR LOWER(p.barcode) LIKE $${params.length})`,
    );
  }

  if (maxPrice != null && !Number.isNaN(Number(maxPrice))) {
    params.push(Number(maxPrice));
    conditions.push(`p.unit_price <= $${params.length}`);
  }

  if (groupId != null && Number.isFinite(Number(groupId))) {
    params.push(Number(groupId));
    conditions.push(`p.group_id = $${params.length}`);
  }

  const whereExtra = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

  const { rows } = await pool.query(
    `SELECT * FROM (${sellableProducts(catalogAll)}) p
     WHERE TRUE ${whereExtra}
     ORDER BY p.product_name
     LIMIT 100`,
    params,
  );

  return rows.map(mapProduct);
}

/** Every sellable product — Counter-POS offline cache snapshot. */
export async function listAllProducts(pool, companyId, branchId, catalogAll = false) {
  const { rows } = await pool.query(
    `SELECT * FROM (${sellableProducts(catalogAll)}) p ORDER BY p.product_name`,
    [companyId, branchId],
  );
  return rows.map(mapProduct);
}

/**
 * A product sold at a branch that never stocked it gets that branch's inventory
 * row (qty 0, main store's pricing) so the sale's stock-out lands on qty_on_hand.
 * Returns the copied average cost (null when no other branch stocks it).
 */
export async function ensureBranchInventoryRow(client, companyId, branchId, productId, actor) {
  const { rows } = await client.query(
    `SELECT s.branch_id
     FROM core.product_inventory s
     JOIN core.branch_master b ON b.company_id = s.company_id AND b.branch_id = s.branch_id
     WHERE s.company_id = $1 AND s.product_id = $2 AND s.branch_id <> $3
       AND NOT EXISTS (SELECT 1 FROM core.product_inventory x
                       WHERE x.company_id = $1 AND x.branch_id = $3 AND x.product_id = $2)
     ORDER BY ((to_jsonb(b) ->> 'location_type') = 'STORE') DESC NULLS LAST, s.branch_id
     LIMIT 1`,
    [companyId, productId, branchId],
  );
  if (!rows.length) return null;
  await ensureInventoryRow(client, companyId, Number(rows[0].branch_id), branchId, productId, actor);
  const { rows: made } = await client.query(
    `SELECT average_cost FROM core.product_inventory
     WHERE company_id = $1 AND branch_id = $2 AND product_id = $3`,
    [companyId, branchId, productId],
  );
  return made.length ? Number(made[0].average_cost ?? 0) : null;
}
