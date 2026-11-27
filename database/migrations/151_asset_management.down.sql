-- Down for 151_asset_management.sql. Drops all asset data — back up first.
DELETE FROM core.role_permission       WHERE permission_code LIKE 'asset.%';
DELETE FROM core.software_type_feature WHERE feature_code LIKE 'asset%'
   OR software_type_id = (SELECT software_type_id FROM core.software_type_master WHERE software_code = 'ASSET');
DELETE FROM core.plan_feature          WHERE feature_code LIKE 'asset%';
DO $$ BEGIN
  IF to_regclass('core.tenant_feature_override') IS NOT NULL THEN
    DELETE FROM core.tenant_feature_override WHERE feature_code LIKE 'asset%';
  END IF;
END $$;
DELETE FROM core.permission_master     WHERE feature_code LIKE 'asset.%';
DELETE FROM core.feature_master        WHERE pack_code = 'asset';
DELETE FROM core.software_type_master  WHERE software_code = 'ASSET'
   AND NOT EXISTS (SELECT 1 FROM core.company_master c
                    JOIN core.software_type_master st ON st.software_type_id = c.software_type_id
                   WHERE st.software_code = 'ASSET');
DROP SCHEMA IF EXISTS asset CASCADE;
