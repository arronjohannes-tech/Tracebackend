ALTER TABLE organization_api_config
  ADD COLUMN IF NOT EXISTS eudr_v2_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS eudr_v2_assessments_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS eudr_v2_ui_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS eudr_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'not_configured', 'reconciliation_required')),
  phase text NOT NULL DEFAULT 'queued',
  risk text CHECK (risk IS NULL OR risk IN ('low', 'medium', 'high')),
  rule_version text NOT NULL DEFAULT 'eudr-v2.0.0',
  source_versions jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS eudr_assessments_org_created_idx
  ON eudr_assessments (organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS eudr_assessment_plots (
  assessment_id uuid NOT NULL REFERENCES eudr_assessments(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plot_id uuid NOT NULL,
  forest_2020 boolean,
  forest_area_ha numeric(14,4) CHECK (forest_area_ha IS NULL OR forest_area_ha >= 0),
  forest_share_pct numeric(5,2) CHECK (forest_share_pct IS NULL OR (forest_share_pct >= 0 AND forest_share_pct <= 100)),
  baseline_confidence numeric(4,3) CHECK (baseline_confidence IS NULL OR (baseline_confidence >= 0 AND baseline_confidence <= 1)),
  change_detected boolean,
  change_score numeric(4,3) CHECK (change_score IS NULL OR (change_score >= 0 AND change_score <= 1)),
  first_change_date date,
  change_confidence numeric(4,3) CHECK (change_confidence IS NULL OR (change_confidence >= 0 AND change_confidence <= 1)),
  risk text CHECK (risk IS NULL OR risk IN ('low', 'medium', 'high')),
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assessment_id, plot_id),
  FOREIGN KEY (organization_id, plot_id) REFERENCES plots(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS eudr_assessment_plots_org_plot_idx
  ON eudr_assessment_plots (organization_id, plot_id);

CREATE TABLE IF NOT EXISTS eudr_satellite_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assessment_id uuid NOT NULL REFERENCES eudr_assessments(id) ON DELETE CASCADE,
  plot_id uuid NOT NULL,
  source text NOT NULL CHECK (length(trim(source)) BETWEEN 1 AND 120),
  source_version text,
  acquisition_date date,
  storage_key text,
  mime_type text,
  sha256 text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, plot_id) REFERENCES plots(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS eudr_satellite_evidence_assessment_idx
  ON eudr_satellite_evidence (assessment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS eudr_risk_factors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assessment_id uuid NOT NULL REFERENCES eudr_assessments(id) ON DELETE CASCADE,
  plot_id uuid NOT NULL,
  factor_code text NOT NULL CHECK (length(trim(factor_code)) BETWEEN 1 AND 120),
  factor_weight numeric(8,4) NOT NULL DEFAULT 0,
  factor_value numeric(12,4),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assessment_id, plot_id, factor_code),
  FOREIGN KEY (organization_id, plot_id) REFERENCES plots(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS eudr_risk_factors_assessment_plot_idx
  ON eudr_risk_factors (assessment_id, plot_id);

DROP TRIGGER IF EXISTS eudr_assessments_set_updated_at ON eudr_assessments;
CREATE TRIGGER eudr_assessments_set_updated_at
  BEFORE UPDATE ON eudr_assessments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS eudr_assessment_plots_set_updated_at ON eudr_assessment_plots;
CREATE TRIGGER eudr_assessment_plots_set_updated_at
  BEFORE UPDATE ON eudr_assessment_plots
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE eudr_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE eudr_assessments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS eudr_assessments_tenant_policy ON eudr_assessments;
CREATE POLICY eudr_assessments_tenant_policy ON eudr_assessments
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE eudr_assessment_plots ENABLE ROW LEVEL SECURITY;
ALTER TABLE eudr_assessment_plots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS eudr_assessment_plots_tenant_policy ON eudr_assessment_plots;
CREATE POLICY eudr_assessment_plots_tenant_policy ON eudr_assessment_plots
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE eudr_satellite_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE eudr_satellite_evidence FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS eudr_satellite_evidence_tenant_policy ON eudr_satellite_evidence;
CREATE POLICY eudr_satellite_evidence_tenant_policy ON eudr_satellite_evidence
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE eudr_risk_factors ENABLE ROW LEVEL SECURITY;
ALTER TABLE eudr_risk_factors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS eudr_risk_factors_tenant_policy ON eudr_risk_factors;
CREATE POLICY eudr_risk_factors_tenant_policy ON eudr_risk_factors
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());
