-- Counter POS: which Cash In / Cash Out options the till shows, and which ones count notes (denoms).
-- JSON {"in":{"GENERAL":{"show":true,"notes":false},...},"out":{...}}. Empty = till default
-- (In: Cash, Opening Float*, Petty Cash* · Out: Cash, Petty Cash, Expense · *= count notes).
-- Set in ERP → Company Settings → POS Settings.
INSERT INTO core.parameter_definition (module, parameter_key, parameter_name, value_type, default_value, category, sort_order, is_active)
VALUES ('POS', 'cash_in_out_options', 'Cash In / Out options', 'text', '', 'BILLING', 32, true)
ON CONFLICT (module, parameter_key) DO NOTHING;
