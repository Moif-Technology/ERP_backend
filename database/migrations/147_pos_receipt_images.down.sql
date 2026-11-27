DELETE FROM core.parameter_definition
WHERE module = 'POS'
  AND parameter_key IN ('receipt_logo_image', 'receipt_footer_image');
