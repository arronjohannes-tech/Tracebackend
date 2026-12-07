CREATE TABLE IF NOT EXISTS shipment_producer_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL,
  producer_id uuid NOT NULL,
  quantity_kg numeric(14,3) NOT NULL CHECK (quantity_kg > 0),
  position integer NOT NULL DEFAULT 1 CHECK (position >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, shipment_id, producer_id),
  FOREIGN KEY (organization_id, shipment_id) REFERENCES shipments (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, producer_id) REFERENCES suppliers (organization_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS shipment_producer_allocations_org_shipment_pos_idx
  ON shipment_producer_allocations (organization_id, shipment_id, position, created_at);

DROP TRIGGER IF EXISTS shipment_producer_allocations_set_updated_at ON shipment_producer_allocations;
CREATE TRIGGER shipment_producer_allocations_set_updated_at
  BEFORE UPDATE ON shipment_producer_allocations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE shipment_producer_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipment_producer_allocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS shipment_producer_allocations_tenant_policy ON shipment_producer_allocations;
CREATE POLICY shipment_producer_allocations_tenant_policy ON shipment_producer_allocations
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

CREATE TABLE IF NOT EXISTS shipment_producer_farm_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  producer_allocation_id uuid NOT NULL REFERENCES shipment_producer_allocations(id) ON DELETE CASCADE,
  farm_name text NOT NULL DEFAULT '' CHECK (length(trim(farm_name)) > 0 AND length(farm_name) <= 200),
  quantity_kg numeric(14,3) NOT NULL CHECK (quantity_kg > 0),
  position integer NOT NULL DEFAULT 1 CHECK (position >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS shipment_producer_farm_allocations_org_producer_idx
  ON shipment_producer_farm_allocations (organization_id, producer_allocation_id, position, created_at);

DROP TRIGGER IF EXISTS shipment_producer_farm_allocations_set_updated_at ON shipment_producer_farm_allocations;
CREATE TRIGGER shipment_producer_farm_allocations_set_updated_at
  BEFORE UPDATE ON shipment_producer_farm_allocations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE shipment_producer_farm_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipment_producer_farm_allocations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS shipment_producer_farm_allocations_tenant_policy ON shipment_producer_farm_allocations;
CREATE POLICY shipment_producer_farm_allocations_tenant_policy ON shipment_producer_farm_allocations
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

CREATE TABLE IF NOT EXISTS charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL,
  producer_id uuid,
  producer_name text NOT NULL DEFAULT '',
  farm_name text NOT NULL DEFAULT '' CHECK (length(trim(farm_name)) > 0 AND length(farm_name) <= 200),
  quantity_kg numeric(14,3) NOT NULL CHECK (quantity_kg > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'assigned', 'completed')),
  agent_user_id uuid,
  agent_group_id text,
  assignment_notified_at timestamptz,
  warning_codes text[] NOT NULL DEFAULT '{}'::text[],
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, shipment_id) REFERENCES shipments (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, producer_id) REFERENCES suppliers (organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, agent_user_id) REFERENCES users (organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, created_by) REFERENCES users (organization_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS charges_org_shipment_idx
  ON charges (organization_id, shipment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS charges_org_status_idx
  ON charges (organization_id, status, created_at DESC);

DROP TRIGGER IF EXISTS charges_set_updated_at ON charges;
CREATE TRIGGER charges_set_updated_at
  BEFORE UPDATE ON charges
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE charges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS charges_tenant_policy ON charges;
CREATE POLICY charges_tenant_policy ON charges
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE role_permissions DROP CONSTRAINT IF EXISTS role_permissions_section_check;
ALTER TABLE role_permissions ADD CONSTRAINT role_permissions_section_check
  CHECK (section IN (
    'overview','suppliers','farmers','plots','shipments','charges','risk','dds','guide',
    'partner-groups','product-groups','users','roles','user-groups','user-business'
  ));
