CREATE TABLE IF NOT EXISTS farmers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  code integer NOT NULL CHECK (code > 0),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  sex text NOT NULL DEFAULT '' CHECK (length(sex) <= 20),
  kebele text NOT NULL DEFAULT '' CHECK (length(kebele) <= 100),
  total_land_holding_size numeric(12,4) CHECK (total_land_holding_size IS NULL OR total_land_holding_size >= 0),
  coffee_farm_unit_size numeric(12,4) CHECK (coffee_farm_unit_size IS NULL OR coffee_farm_unit_size >= 0),
  geometry_type text NOT NULL DEFAULT 'point' CHECK (length(geometry_type) <= 40),
  latitude numeric(9,6) CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  longitude numeric(9,6) CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
  altitude numeric(8,2),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code)
);
CREATE INDEX IF NOT EXISTS farmers_org_name_idx ON farmers (organization_id, lower(name));

DROP TRIGGER IF EXISTS farmers_set_updated_at ON farmers;
CREATE TRIGGER farmers_set_updated_at
  BEFORE UPDATE ON farmers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE farmers ENABLE ROW LEVEL SECURITY;
ALTER TABLE farmers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS farmers_tenant_policy ON farmers;
CREATE POLICY farmers_tenant_policy ON farmers
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE role_permissions DROP CONSTRAINT IF EXISTS role_permissions_section_check;
ALTER TABLE role_permissions ADD CONSTRAINT role_permissions_section_check
  CHECK (section IN (
    'overview','suppliers','farmers','plots','shipments','risk','dds','guide',
    'partner-groups','product-groups','users','roles','user-groups','user-business'
  ));
