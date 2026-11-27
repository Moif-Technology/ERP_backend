-- 151: Asset Management — register assets, print barcode labels, scan them
-- out (to a customer or an employee) and back in (with condition + damage reason),
-- and report on every movement. Register + reports only: no depreciation, no ledger.
--
-- Sold two ways:
--   * standalone  → new software type ASSET (id 10)
--   * add-on      → granted to ERP (type 6) here; any other type via
--                   core.tenant_feature_override (Super Admin → Tenant → overrides)
--
-- Run with: node scripts/run-migration.mjs 151_asset_management.sql
-- Re-run safe (IF NOT EXISTS / ON CONFLICT everywhere).

CREATE SCHEMA IF NOT EXISTS asset;

-- ============================================================================
-- 1. MASTERS
-- ============================================================================

CREATE TABLE IF NOT EXISTS asset.category_master (
  id             BIGSERIAL     PRIMARY KEY,
  company_id     BIGINT        NOT NULL,
  category_name  VARCHAR(150)  NOT NULL,
  record_status  VARCHAR(20)   NOT NULL DEFAULT 'ACTIVE',
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_by     BIGINT,
  modified_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  modified_by    BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_category_name
  ON asset.category_master (company_id, LOWER(category_name)) WHERE record_status <> 'DELETED';

-- Reasons picked from a list: DAMAGE (on scan-in), OUT (purpose on scan-out),
-- STATUS (repair / lost / dispose).
CREATE TABLE IF NOT EXISTS asset.reason_master (
  id             BIGSERIAL     PRIMARY KEY,
  company_id     BIGINT        NOT NULL,
  reason_type    VARCHAR(10)   NOT NULL CHECK (reason_type IN ('DAMAGE', 'OUT', 'STATUS')),
  reason_name    VARCHAR(150)  NOT NULL,
  record_status  VARCHAR(20)   NOT NULL DEFAULT 'ACTIVE',
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_by     BIGINT,
  modified_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  modified_by    BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_reason_name
  ON asset.reason_master (company_id, reason_type, LOWER(reason_name)) WHERE record_status <> 'DELETED';

-- ============================================================================
-- 2. ASSET REGISTER — one row per physical asset
-- ============================================================================

CREATE TABLE IF NOT EXISTS asset.asset_master (
  id               BIGSERIAL     PRIMARY KEY,
  company_id       BIGINT        NOT NULL,
  branch_id        BIGINT        NOT NULL,             -- core.branch_master.branch_id (where it lives)
  asset_code       VARCHAR(30)   NOT NULL,             -- auto AST-00001, printed as the barcode
  tag_no           VARCHAR(60),                        -- optional existing tag; also scannable
  asset_name       VARCHAR(200)  NOT NULL,
  category_id      BIGINT        NOT NULL REFERENCES asset.category_master (id),
  brand            VARCHAR(100),
  model            VARCHAR(100),
  serial_no        VARCHAR(100),
  location         VARCHAR(150),                       -- room / site, free text
  purchase_date    DATE,
  purchase_cost    NUMERIC(18,2),
  supplier_name    VARCHAR(200),
  invoice_ref      VARCHAR(60),
  warranty_end     DATE,
  -- AVAILABLE | OUT | DAMAGED | REPAIR | LOST | DISPOSED
  status           VARCHAR(20)   NOT NULL DEFAULT 'AVAILABLE',
  -- current holder while status = OUT
  holder_type      VARCHAR(10)   CHECK (holder_type IN ('CUSTOMER', 'EMPLOYEE')),
  customer_id      BIGINT,                             -- biz.customer_master.customer_id (business id)
  employee_id      BIGINT,                             -- hr.employee_master.id
  out_movement_id  BIGINT,
  out_at           TIMESTAMPTZ,
  expected_return  DATE,
  notes            TEXT,
  record_status    VARCHAR(20)   NOT NULL DEFAULT 'ACTIVE',
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_by       BIGINT,
  modified_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  modified_by      BIGINT,
  CONSTRAINT ck_asset_status CHECK (status IN ('AVAILABLE','OUT','DAMAGED','REPAIR','LOST','DISPOSED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_code
  ON asset.asset_master (company_id, UPPER(asset_code)) WHERE record_status <> 'DELETED';
CREATE UNIQUE INDEX IF NOT EXISTS uq_asset_tag_no
  ON asset.asset_master (company_id, UPPER(tag_no)) WHERE tag_no IS NOT NULL AND record_status <> 'DELETED';
CREATE INDEX IF NOT EXISTS idx_asset_company_status ON asset.asset_master (company_id, status);
CREATE INDEX IF NOT EXISTS idx_asset_category       ON asset.asset_master (company_id, category_id);
CREATE INDEX IF NOT EXISTS idx_asset_customer       ON asset.asset_master (company_id, customer_id) WHERE customer_id IS NOT NULL;

-- ============================================================================
-- 3. MOVEMENTS — the audit trail. One row per asset per action.
--    OUT / IN rows from one scan session share a doc_no (AOUT-0001 / AIN-0001).
-- ============================================================================

CREATE TABLE IF NOT EXISTS asset.movement (
  id               BIGSERIAL     PRIMARY KEY,
  company_id       BIGINT        NOT NULL,
  branch_id        BIGINT        NOT NULL,
  doc_no           VARCHAR(30),
  movement_type    VARCHAR(10)   NOT NULL CHECK (movement_type IN ('OUT','IN','STATUS','TRANSFER')),
  asset_id         BIGINT        NOT NULL REFERENCES asset.asset_master (id),
  holder_type      VARCHAR(10),
  customer_id      BIGINT,
  employee_id      BIGINT,
  reason_id        BIGINT        REFERENCES asset.reason_master (id),  -- OUT purpose / IN damage / STATUS reason
  from_status      VARCHAR(20),
  to_status        VARCHAR(20)   NOT NULL,
  condition        VARCHAR(10)   CHECK (condition IN ('GOOD','DAMAGED')), -- IN only
  damage_charge    NUMERIC(18,2),
  expected_return  DATE,                                                 -- OUT only
  out_movement_id  BIGINT        REFERENCES asset.movement (id),         -- IN → the OUT it closes
  from_branch_id   BIGINT,                                               -- TRANSFER only
  to_branch_id     BIGINT,
  remarks          VARCHAR(500),
  moved_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  moved_by         BIGINT
);
CREATE INDEX IF NOT EXISTS idx_asset_movement_company_date ON asset.movement (company_id, moved_at DESC);
CREATE INDEX IF NOT EXISTS idx_asset_movement_asset        ON asset.movement (asset_id, moved_at DESC);
CREATE INDEX IF NOT EXISTS idx_asset_movement_doc          ON asset.movement (company_id, doc_no) WHERE doc_no IS NOT NULL;

-- ============================================================================
-- 4. Software type ASSET (standalone sale). Insert only if the code is new; a
--    clash on id 10 with another code fails loudly instead of granting silently.
-- ============================================================================

INSERT INTO core.software_type_master (software_type_id, software_code, software_name)
SELECT 10, 'ASSET', 'Asset Management'
WHERE NOT EXISTS (SELECT 1 FROM core.software_type_master WHERE software_code = 'ASSET');

-- ============================================================================
-- 5. Features, permissions, plan rows, software-type grants, admin role grants
--    (pattern from 102_service_case_management.sql)
-- ============================================================================

INSERT INTO core.feature_master
  (feature_code, feature_name, pack_code, parent_feature_code, feature_type, sort_order, is_active)
VALUES
  ('asset',           'Asset Management',       'asset', NULL,    'pack',    900, TRUE),
  ('asset.masters',   'Categories & Reasons',   'asset', 'asset', 'feature', 901, TRUE),
  ('asset.register',  'Asset Register',         'asset', 'asset', 'feature', 902, TRUE),
  ('asset.movements', 'Scan Out / In',          'asset', 'asset', 'feature', 903, TRUE),
  ('asset.reports',   'Reports',                'asset', 'asset', 'feature', 904, TRUE)
ON CONFLICT (feature_code) DO UPDATE SET
  feature_name        = EXCLUDED.feature_name,
  pack_code           = EXCLUDED.pack_code,
  parent_feature_code = EXCLUDED.parent_feature_code,
  feature_type        = EXCLUDED.feature_type,
  sort_order          = EXCLUDED.sort_order,
  is_active           = EXCLUDED.is_active,
  updated_at          = NOW();

INSERT INTO core.permission_master
  (permission_code, feature_code, action_code, permission_name, is_active, sort_order)
SELECT f.feature_code || '.' || a.action_code, f.feature_code, a.action_code,
       f.feature_name || ' - ' || INITCAP(a.action_code), TRUE, f.sort_order * 10 + a.action_sort
FROM core.feature_master f
CROSS JOIN (VALUES ('view',1),('create',2),('edit',3),('delete',4)) AS a(action_code, action_sort)
WHERE f.pack_code = 'asset' AND f.feature_type = 'feature'
ON CONFLICT (permission_code) DO UPDATE SET
  feature_code    = EXCLUDED.feature_code,
  action_code     = EXCLUDED.action_code,
  permission_name = EXCLUDED.permission_name,
  is_active       = EXCLUDED.is_active,
  sort_order      = EXCLUDED.sort_order;

-- Plan tier: pro/custom on, basic/standard off (same as Service). Change here if pricing differs.
INSERT INTO core.plan_feature (plan_code, feature_code, is_enabled)
SELECT p.plan_code, f.feature_code,
       CASE WHEN p.plan_code IN ('pro', 'custom') THEN TRUE ELSE FALSE END
FROM core.plan_master p
CROSS JOIN core.feature_master f
WHERE f.pack_code = 'asset'
  AND f.is_active = TRUE
  AND p.plan_code IN ('basic', 'standard', 'pro', 'custom')
ON CONFLICT (plan_code, feature_code) DO NOTHING;

-- Granted (included regardless of plan) on the ASSET type and on plain ERP.
INSERT INTO core.software_type_feature (software_type_id, feature_code, is_granted)
SELECT st.software_type_id, f.feature_code, TRUE
FROM core.feature_master f
CROSS JOIN core.software_type_master st
WHERE f.pack_code = 'asset' AND f.is_active = TRUE
  AND st.software_code IN ('ASSET', 'ERP')
ON CONFLICT (software_type_id, feature_code) DO UPDATE SET is_granted = EXCLUDED.is_granted;

-- Standalone ASSET tenants get the core pack (users, roles, settings, customers…)
-- plus the customer master screens for the rent-out picker. DO UPDATE because the
-- API's startup seeder (featureCatalogSeed.js) may already have inserted these as
-- not-granted if it ran before this migration.
INSERT INTO core.software_type_feature (software_type_id, feature_code, is_granted)
SELECT st.software_type_id, f.feature_code, TRUE
FROM core.feature_master f
JOIN core.software_type_master st ON st.software_code = 'ASSET'
WHERE (f.pack_code = 'core' OR f.feature_code = 'backoffice.customers') AND f.is_active = TRUE
ON CONFLICT (software_type_id, feature_code) DO UPDATE SET is_granted = TRUE;

-- Admin role (role_id = 1) gets every asset permission in every existing company.
INSERT INTO core.role_permission (company_id, role_id, permission_code, is_allowed)
SELECT rm.company_id, rm.role_id, pm.permission_code, TRUE
FROM core.role_master rm
CROSS JOIN core.permission_master pm
WHERE rm.role_id = 1
  AND pm.feature_code LIKE 'asset.%'
  AND pm.is_active = TRUE
  AND rm.record_status = 'ACTIVE'
ON CONFLICT (company_id, role_id, permission_code)
DO UPDATE SET is_allowed = TRUE, updated_at = NOW();
