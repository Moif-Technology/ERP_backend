-- Counter POS Hold / Recall (pos.order_list): make it manageable from the UI.
-- The catalog row and its permissions were inactive, which hid them from the
-- super admin Features tab and ERP Handle Permissions (and a role save there
-- silently dropped any grants).
--
-- Opt-in per company: software-type rows are pre-seeded with is_granted = FALSE
-- so ensureFeatureCatalog() (ON CONFLICT DO NOTHING) cannot force it on for
-- every POS/Restaurant/Salon tenant. Plan decides (basic = off), super admin
-- tenant override turns it on, Handle Permissions grants it to roles.

UPDATE core.feature_master
SET feature_name = 'Hold / Recall Bills (Order list)', updated_at = NOW()
WHERE feature_code = 'pos.order_list';

INSERT INTO core.software_type_feature (software_type_id, feature_code, is_granted, created_at)
SELECT stm.software_type_id, 'pos.order_list', FALSE, NOW()
FROM core.software_type_master stm
ON CONFLICT (software_type_id, feature_code) DO NOTHING;

UPDATE core.feature_master
SET is_active = TRUE, updated_at = NOW()
WHERE feature_code = 'pos.order_list';

UPDATE core.permission_master
SET is_active = TRUE, updated_at = NOW()
WHERE feature_code = 'pos.order_list';
