CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  short_text_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  product_type text NOT NULL DEFAULT 'N' CHECK (product_type IN ('I', 'N')),
  weight numeric(14,3),
  volume numeric(14,3),
  legal_requirement boolean NOT NULL DEFAULT false,
  legal_requirement_name text NOT NULL DEFAULT '' CHECK (length(legal_requirement_name) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (weight IS NULL OR weight >= 0),
  CHECK (volume IS NULL OR volume >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS products_org_id_idx ON products (organization_id, id);
CREATE INDEX IF NOT EXISTS products_org_created_idx ON products (organization_id, created_at DESC);

DROP TRIGGER IF EXISTS products_set_updated_at ON products;
CREATE TRIGGER products_set_updated_at
  BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS products_tenant_policy ON products;
CREATE POLICY products_tenant_policy ON products
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE shipments
  ADD COLUMN IF NOT EXISTS customer_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'shipments_customer_organization_fk'
  ) THEN
    ALTER TABLE shipments
      ADD CONSTRAINT shipments_customer_organization_fk
      FOREIGN KEY (organization_id, customer_id)
      REFERENCES suppliers (organization_id, id)
      ON DELETE RESTRICT;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS shipment_suppliers (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  position integer NOT NULL DEFAULT 1 CHECK (position >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, shipment_id, supplier_id),
  FOREIGN KEY (organization_id, shipment_id) REFERENCES shipments (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, supplier_id) REFERENCES suppliers (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS shipment_suppliers_org_shipment_pos_idx
  ON shipment_suppliers (organization_id, shipment_id, position, created_at);

ALTER TABLE shipment_suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipment_suppliers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS shipment_suppliers_tenant_policy ON shipment_suppliers;
CREATE POLICY shipment_suppliers_tenant_policy ON shipment_suppliers
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

CREATE TABLE IF NOT EXISTS shipment_products (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL,
  product_id uuid NOT NULL,
  quantity_kg numeric(14,3) NOT NULL CHECK (quantity_kg > 0),
  position integer NOT NULL DEFAULT 1 CHECK (position >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, shipment_id, product_id),
  FOREIGN KEY (organization_id, shipment_id) REFERENCES shipments (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, product_id) REFERENCES products (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS shipment_products_org_shipment_pos_idx
  ON shipment_products (organization_id, shipment_id, position, created_at);

ALTER TABLE shipment_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipment_products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS shipment_products_tenant_policy ON shipment_products;
CREATE POLICY shipment_products_tenant_policy ON shipment_products
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

INSERT INTO products (
  organization_id, name_json, short_text_json, product_type, legal_requirement, legal_requirement_name
)
SELECT DISTINCT
  s.organization_id,
  jsonb_build_object('de', s.product, 'en', s.product, 'am', s.product),
  jsonb_build_object('de', '', 'en', '', 'am', ''),
  'N',
  false,
  ''
FROM shipments s
WHERE length(trim(s.product)) > 0
  AND NOT EXISTS (
    SELECT 1
    FROM products p
    WHERE p.organization_id = s.organization_id
      AND COALESCE(p.name_json->>'de', '') = s.product
  );

INSERT INTO shipment_products (
  organization_id, shipment_id, product_id, quantity_kg, position
)
SELECT
  s.organization_id,
  s.id,
  p.id,
  s.quantity_kg,
  1
FROM shipments s
JOIN products p
  ON p.organization_id = s.organization_id
 AND COALESCE(p.name_json->>'de', '') = s.product
WHERE NOT EXISTS (
  SELECT 1
  FROM shipment_products sp
  WHERE sp.organization_id = s.organization_id
    AND sp.shipment_id = s.id
    AND sp.product_id = p.id
);

INSERT INTO shipment_suppliers (
  organization_id, shipment_id, supplier_id, position
)
SELECT
  s.organization_id,
  s.id,
  s.supplier_id,
  1
FROM shipments s
WHERE s.supplier_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM shipment_suppliers ss
    WHERE ss.organization_id = s.organization_id
      AND ss.shipment_id = s.id
      AND ss.supplier_id = s.supplier_id
  );
