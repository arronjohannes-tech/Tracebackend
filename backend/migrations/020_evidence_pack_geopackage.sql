CREATE TABLE IF NOT EXISTS organization_evidence_pack_geopackage_config (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  source_endpoint text,
  source_api_key_ciphertext text,
  source_api_key_header text NOT NULL DEFAULT 'Authorization',
  source_api_key_prefix text NOT NULL DEFAULT 'Bearer ',
  layers text[] NOT NULL DEFAULT ARRAY[]::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS organization_evidence_pack_geopackage_config_set_updated_at
  ON organization_evidence_pack_geopackage_config;
CREATE TRIGGER organization_evidence_pack_geopackage_config_set_updated_at
  BEFORE UPDATE ON organization_evidence_pack_geopackage_config
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS evidence_pack_geopackage_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('upload', 'endpoint')),
  source_endpoint text,
  source_file_name text,
  layer_names text[] NOT NULL DEFAULT ARRAY[]::text[],
  feature_count integer NOT NULL CHECK (feature_count >= 0),
  imported_by uuid REFERENCES users(id),
  imported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evidence_pack_geopackage_imports_org_imported_idx
  ON evidence_pack_geopackage_imports (organization_id, imported_at DESC);

CREATE TABLE IF NOT EXISTS evidence_pack_geopackage_features (
  id bigserial PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  import_id uuid NOT NULL REFERENCES evidence_pack_geopackage_imports(id) ON DELETE CASCADE,
  layer_name text NOT NULL,
  feature_index integer NOT NULL CHECK (feature_index >= 0),
  geometry geometry(MultiPolygon, 4326) NOT NULL CHECK (ST_IsValid(geometry)),
  properties jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS evidence_pack_geopackage_features_geom_gix
  ON evidence_pack_geopackage_features USING gist (geometry);
CREATE INDEX IF NOT EXISTS evidence_pack_geopackage_features_org_layer_idx
  ON evidence_pack_geopackage_features (organization_id, layer_name);
CREATE INDEX IF NOT EXISTS evidence_pack_geopackage_features_import_idx
  ON evidence_pack_geopackage_features (import_id, feature_index);

ALTER TABLE organization_evidence_pack_geopackage_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_evidence_pack_geopackage_config FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS organization_evidence_pack_geopackage_config_tenant_policy
  ON organization_evidence_pack_geopackage_config;
CREATE POLICY organization_evidence_pack_geopackage_config_tenant_policy
  ON organization_evidence_pack_geopackage_config
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE evidence_pack_geopackage_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE evidence_pack_geopackage_imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS evidence_pack_geopackage_imports_tenant_policy
  ON evidence_pack_geopackage_imports;
CREATE POLICY evidence_pack_geopackage_imports_tenant_policy
  ON evidence_pack_geopackage_imports
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE evidence_pack_geopackage_features ENABLE ROW LEVEL SECURITY;
ALTER TABLE evidence_pack_geopackage_features FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS evidence_pack_geopackage_features_tenant_policy
  ON evidence_pack_geopackage_features;
CREATE POLICY evidence_pack_geopackage_features_tenant_policy
  ON evidence_pack_geopackage_features
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());
