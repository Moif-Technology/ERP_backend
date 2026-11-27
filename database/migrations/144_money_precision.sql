-- 144: money precision follows Company Profile → Decimal Places (core.company_master.decimal_places).
--
-- 1. Fold the old POS currency_precision parameter into company_master.decimal_places and hide it.
-- 2. Widen every numeric(p,2) / numeric(p,3) column to scale 4, keeping the same integer digits
--    (numeric(18,2) → numeric(20,4)). 0–3 decimal companies then share one schema. The API trims
--    trailing zeros on read (src/config/db.js), so "29.21" still reaches clients as "29.21".
-- 3. core.product_inventory.price_with_vat — the exact VAT-inclusive shelf price. A trigger
--    derives it from unit_price + output VAT whenever a writer changes those without setting it.
--
-- Re-runnable. Step 2 rewrites tables under ACCESS EXCLUSIVE locks — run off-hours.
-- Plain views over widened columns are dropped + re-created. Fails (and rolls back) if a
-- materialized view, granted view or generated column depends on one.
BEGIN;

-- 1 ── single decimal setting ───────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('core.company_parameter_value') IS NOT NULL THEN
    UPDATE core.company_master c
       SET decimal_places = LEAST(3, TRUNC(btrim(v.settings->>'currency_precision', ' "')::numeric))::int
      FROM core.company_parameter_value v
     WHERE v.company_id = c.company_id
       AND v.module = 'POS'
       AND btrim(v.settings->>'currency_precision', ' "') ~ '^\d+(\.\d+)?$';
  END IF;

  -- Legacy core.app_parameter outranked the POS setting in the old resolver → applied last.
  IF to_regclass('core.app_parameter') IS NOT NULL THEN
    UPDATE core.company_master c
       SET decimal_places = LEAST(3, TRUNC(p.val))::int
      FROM (
        SELECT DISTINCT ON (company_id) company_id,
               COALESCE(numeric_value, NULLIF(regexp_replace(string_value, '[^0-9.]', '', 'g'), '')::numeric) AS val
          FROM core.app_parameter
         WHERE LOWER(parameter_key) IN ('currency_precision', 'currencyprecession', 'currency_precession')
           AND is_active IS NOT FALSE
         ORDER BY company_id, branch_id NULLS FIRST
      ) p
     WHERE p.company_id = c.company_id AND p.val IS NOT NULL AND p.val >= 0;
  END IF;

  IF to_regclass('core.parameter_definition') IS NOT NULL THEN
    UPDATE core.parameter_definition SET is_active = false
     WHERE module = 'POS' AND parameter_key = 'currency_precision';
  END IF;
END $$;

UPDATE core.company_master SET decimal_places = 2 WHERE decimal_places IS NULL;

-- 2 ── widen money columns to scale 4 ───────────────────────────────────────
-- typmod decode: precision = (typmod-4) >> 16, scale = (typmod-4) & 65535
DO $$
DECLARE t record;
BEGIN
  CREATE TEMP TABLE m144_cols ON COMMIT DROP AS
    SELECT a.attrelid, a.attnum, n.nspname, c.relname, a.attname, a.atttypmod
      FROM pg_attribute a
      JOIN pg_class c     ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE a.atttypid = 'numeric'::regtype
       AND a.atttypmod > 0
       AND ((a.atttypmod - 4) & 65535) IN (2, 3)
       AND a.attnum > 0 AND NOT a.attisdropped AND a.attinhcount = 0
       AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%';

  -- A view blocks ALTER COLUMN TYPE on any column it reads: save every such view (and views
  -- built on those), drop them, widen, re-create. Grants / matviews would be lost → refuse instead.
  CREATE TEMP TABLE m144_views ON COMMIT DROP AS
    WITH RECURSIVE dep(oid, depth) AS (
      SELECT r.ev_class, 1
        FROM pg_depend d
        JOIN pg_rewrite r ON r.oid = d.objid
        JOIN m144_cols k  ON k.attrelid = d.refobjid AND k.attnum = d.refobjsubid
       WHERE d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
         AND r.ev_class <> d.refobjid
      UNION ALL
      SELECT r.ev_class, dep.depth + 1
        FROM dep
        JOIN pg_depend d  ON d.refobjid = dep.oid
        JOIN pg_rewrite r ON r.oid = d.objid
       WHERE d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass
         AND r.ev_class <> dep.oid
    )
    SELECT c.oid::regclass::text AS name, max(dep.depth) AS depth, c.relkind, c.relacl IS NOT NULL AS has_acl,
           pg_get_viewdef(c.oid) AS def, pg_get_userbyid(c.relowner) AS owner
      FROM dep JOIN pg_class c ON c.oid = dep.oid
     GROUP BY c.oid;

  IF EXISTS (SELECT 1 FROM m144_views WHERE relkind <> 'v' OR has_acl) THEN
    RAISE EXCEPTION '144: materialized view or granted view depends on a money column: %',
      (SELECT string_agg(name, ', ') FROM m144_views WHERE relkind <> 'v' OR has_acl);
  END IF;

  FOR t IN SELECT name FROM m144_views ORDER BY depth DESC LOOP
    EXECUTE format('DROP VIEW %s', t.name);
  END LOOP;

  FOR t IN
    SELECT nspname, relname,
           string_agg(format('ALTER COLUMN %I TYPE numeric(%s,4)', attname,
                             ((atttypmod - 4) >> 16) + 4 - ((atttypmod - 4) & 65535)), ', ') AS alters
      FROM m144_cols
     GROUP BY nspname, relname
  LOOP
    EXECUTE format('ALTER TABLE %I.%I %s', t.nspname, t.relname, t.alters);
  END LOOP;

  FOR t IN SELECT * FROM m144_views ORDER BY depth LOOP
    EXECUTE format('CREATE VIEW %s AS %s', t.name, t.def);
    EXECUTE format('ALTER VIEW %s OWNER TO %I', t.name, t.owner);
  END LOOP;
END $$;

-- 3 ── price_with_vat ───────────────────────────────────────────────────────
ALTER TABLE core.product_inventory
  ADD COLUMN IF NOT EXISTS price_with_vat numeric(20,4) NOT NULL DEFAULT 0;

UPDATE core.product_inventory i
   SET price_with_vat = ROUND(COALESCE(i.unit_price, 0) * (1 + COALESCE(i.output_tax_1_rate, 0) / 100),
                              COALESCE(c.decimal_places, 2))
  FROM core.company_master c
 WHERE c.company_id = i.company_id
   AND i.price_with_vat = 0
   AND COALESCE(i.unit_price, 0) <> 0;

CREATE OR REPLACE FUNCTION core.product_inventory_price_with_vat() RETURNS trigger
LANGUAGE plpgsql AS $$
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
  NEW.price_with_vat := ROUND(
    COALESCE(NEW.unit_price, 0) * (1 + COALESCE(NEW.output_tax_1_rate, 0) / 100),
    COALESCE((SELECT decimal_places FROM core.company_master WHERE company_id = NEW.company_id), 2)
  );
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_product_inventory_price_with_vat ON core.product_inventory;
CREATE TRIGGER trg_product_inventory_price_with_vat
  BEFORE INSERT OR UPDATE ON core.product_inventory
  FOR EACH ROW EXECUTE FUNCTION core.product_inventory_price_with_vat();

COMMIT;
