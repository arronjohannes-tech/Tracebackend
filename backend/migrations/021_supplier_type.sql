ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS supplier_type text NOT NULL DEFAULT '';
