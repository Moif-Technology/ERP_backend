-- 155: Selling unit price (excl. VAT) stored at Company Profile → Decimal Places, not 4 dp.
-- price_with_vat stays the exact shelf price; tills sell from it, so line totals stay qty × shelf.
--
-- 1. Backup of every row this changes (core._bak_155_product_inventory_prices).
-- 2. Trigger: keep price_with_vat when the new unit_price is just its rounded net
--    (a 2-dp net rebuilt × 1.05 misses the shelf price ~5% of the time: 0.31 → 0.30 → 0.32).
-- 3. Round existing unit prices: from price_with_vat when set, else from unit_price.
-- Re-runnable: backup only fills once; step 3 touches only rows not yet rounded.
BEGIN;

CREATE TABLE IF NOT EXISTS core._bak_155_product_inventory_prices AS
SELECT i.company_id, i.branch_id, i.product_id, i.unit_price, i.price_with_vat, NOW() AS backed_up_at
FROM core.product_inventory i
WHERE FALSE;

INSERT INTO core._bak_155_product_inventory_prices (company_id, branch_id, product_id, unit_price, price_with_vat, backed_up_at)
SELECT i.company_id, i.branch_id, i.product_id, i.unit_price, i.price_with_vat, NOW()
FROM core.product_inventory i
JOIN core.company_master cm ON cm.company_id = i.company_id
WHERE i.unit_price <> ROUND(i.unit_price, COALESCE(cm.decimal_places, 2))
  AND NOT EXISTS (SELECT 1 FROM core._bak_155_product_inventory_prices b
                  WHERE b.company_id = i.company_id AND b.branch_id = i.branch_id AND b.product_id = i.product_id);

CREATE OR REPLACE FUNCTION core.product_inventory_price_with_vat() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  dp int;
BEGIN
  -- Writer set price_with_vat itself (Product Entry) → keep it as typed.
  IF TG_OP = 'UPDATE' AND NEW.price_with_vat IS DISTINCT FROM OLD.price_with_vat THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND COALESCE(NEW.price_with_vat, 0) <> 0 THEN
    RETURN NEW;
  END IF;
  -- Stock / qty updates: price inputs unchanged → nothing to do.
  IF TG_OP = 'UPDATE'
     AND NEW.unit_price IS NOT DISTINCT FROM OLD.unit_price
     AND NEW.output_tax_1_rate IS NOT DISTINCT FROM OLD.output_tax_1_rate THEN
    RETURN NEW;
  END IF;
  dp := COALESCE((SELECT decimal_places FROM core.company_master WHERE company_id = NEW.company_id), 2);
  -- New unit_price is the rounded net of the current shelf price → keep the shelf price.
  IF TG_OP = 'UPDATE'
     AND NEW.output_tax_1_rate IS NOT DISTINCT FROM OLD.output_tax_1_rate
     AND COALESCE(NEW.price_with_vat, 0) <> 0
     AND ROUND(NEW.price_with_vat / (1 + COALESCE(NEW.output_tax_1_rate, 0) / 100), dp) = ROUND(COALESCE(NEW.unit_price, 0), dp) THEN
    RETURN NEW;
  END IF;
  NEW.price_with_vat := ROUND(
    COALESCE(NEW.unit_price, 0) * (1 + COALESCE(NEW.output_tax_1_rate, 0) / 100),
    dp
  );
  RETURN NEW;
END $$;

UPDATE core.product_inventory i
SET unit_price = CASE
      WHEN COALESCE(i.price_with_vat, 0) <> 0
        THEN ROUND(i.price_with_vat / (1 + COALESCE(i.output_tax_1_rate, 0) / 100), COALESCE(cm.decimal_places, 2))
      ELSE ROUND(i.unit_price, COALESCE(cm.decimal_places, 2))
    END
FROM core.company_master cm
WHERE cm.company_id = i.company_id
  AND i.unit_price <> ROUND(i.unit_price, COALESCE(cm.decimal_places, 2));

COMMIT;
