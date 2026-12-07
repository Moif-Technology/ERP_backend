-- Counter POS: % buttons on the Bill / Line Discount screen (comma list, e.g. "5,10,25").
-- Set in ERP → Company Settings → POS Settings. Empty = till default 5,10,25.
INSERT INTO core.parameter_definition (module, parameter_key, parameter_name, value_type, default_value, category, sort_order, is_active)
VALUES ('POS', 'discount_presets', 'Discount % buttons', 'text', '5,10,25', 'BILLING', 31, true)
ON CONFLICT (module, parameter_key) DO NOTHING;
