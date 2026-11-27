-- Down for 144. Widened columns stay at scale 4: narrowing back would silently drop the
-- third/fourth decimal of every stored amount. Only the additive parts are reverted.
BEGIN;

DROP TRIGGER IF EXISTS trg_product_inventory_price_with_vat ON core.product_inventory;
DROP FUNCTION IF EXISTS core.product_inventory_price_with_vat();
ALTER TABLE core.product_inventory DROP COLUMN IF EXISTS price_with_vat;

UPDATE core.parameter_definition SET is_active = true
 WHERE module = 'POS' AND parameter_key = 'currency_precision';

COMMIT;
