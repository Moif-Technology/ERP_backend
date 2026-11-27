-- Counter POS: bill net at/above this amount → till asks "give a discount?" before billing.
-- Set in ERP → Branch Management → POS Configuration. 0 = off.
INSERT INTO core.parameter_definition (module, parameter_key, parameter_name, value_type, default_value, category, sort_order, is_active)
VALUES ('POS', 'discount_prompt_amount', 'Ask for discount when bill reaches', 'number', '0', 'BILLING', 30, true)
ON CONFLICT (module, parameter_key) DO NOTHING;
