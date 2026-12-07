-- Undo 155: restore 4-dp unit prices from the backup and the 144 trigger body.
BEGIN;

CREATE OR REPLACE FUNCTION core.product_inventory_price_with_vat() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.price_with_vat IS DISTINCT FROM OLD.price_with_vat THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND COALESCE(NEW.price_with_vat, 0) <> 0 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.unit_price IS NOT DISTINCT FROM OLD.unit_price
     AND NEW.output_tax_1_rate IS NOT DISTINCT FROM OLD.output_tax_1_rate THEN
    RETURN NEW;
  END IF;
  NEW.price_with_vat := ROUND(
    COALESCE(NEW.unit_price, 0) * (1 + COALESCE(NEW.output_tax_1_rate, 0) / 100),
    COALESCE((SELECT decimal_places FROM core.company_master WHERE company_id = NEW.company_id), 2)
  );
  RETURN NEW;
END $$;

-- price_with_vat set explicitly so the trigger keeps it.
UPDATE core.product_inventory i
SET unit_price = b.unit_price, price_with_vat = b.price_with_vat
FROM core._bak_155_product_inventory_prices b
WHERE b.company_id = i.company_id AND b.branch_id = i.branch_id AND b.product_id = i.product_id;

COMMIT;
