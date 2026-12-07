ALTER TABLE farmers
  ADD COLUMN IF NOT EXISTS deforestation_risk text
    NOT NULL DEFAULT 'unclassified_no_gps'
    CHECK (deforestation_risk IN (
      'high',
      'medium',
      'low',
      'unclassified_no_gps',
      'unavailable_no_evidence'
    )),
  ADD COLUMN IF NOT EXISTS deforestation_risk_reason text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS deforestation_risk_distance_m integer,
  ADD COLUMN IF NOT EXISTS deforestation_risk_feature_id bigint,
  ADD COLUMN IF NOT EXISTS deforestation_risk_feature_layer text,
  ADD COLUMN IF NOT EXISTS deforestation_risk_feature_name text,
  ADD COLUMN IF NOT EXISTS deforestation_risk_updated_at timestamptz;

ALTER TABLE plots
  ADD COLUMN IF NOT EXISTS deforestation_risk text
    NOT NULL DEFAULT 'unavailable_no_evidence'
    CHECK (deforestation_risk IN (
      'high',
      'medium',
      'low',
      'unclassified_no_gps',
      'unavailable_no_evidence'
    )),
  ADD COLUMN IF NOT EXISTS deforestation_risk_reason text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS deforestation_risk_distance_m integer,
  ADD COLUMN IF NOT EXISTS deforestation_risk_feature_id bigint,
  ADD COLUMN IF NOT EXISTS deforestation_risk_feature_layer text,
  ADD COLUMN IF NOT EXISTS deforestation_risk_feature_name text,
  ADD COLUMN IF NOT EXISTS deforestation_risk_updated_at timestamptz;

CREATE OR REPLACE FUNCTION compute_deforestation_risk_for_geometry(
  org_id uuid,
  target geometry
) RETURNS TABLE (
  risk text,
  reason text,
  distance_m integer,
  feature_id bigint,
  feature_layer text,
  feature_name text,
  evaluated_at timestamptz
) LANGUAGE plpgsql
AS $$
DECLARE
  nearest record;
  distance_km numeric;
BEGIN
  IF target IS NULL THEN
    RETURN QUERY SELECT
      'unclassified_no_gps'::text,
      'No GPS geometry available for risk classification.'::text,
      NULL::integer,
      NULL::bigint,
      NULL::text,
      NULL::text,
      now();
    RETURN;
  END IF;

  SELECT
    feature.id,
    feature.layer_name,
    COALESCE(
      NULLIF(feature.properties->>'name', ''),
      NULLIF(feature.properties->>'Name', ''),
      NULLIF(feature.properties->>'title', ''),
      feature.layer_name
    ) AS feature_name,
    ST_Distance(target::geography, feature.geometry::geography) AS distance_m,
    ST_Intersects(target, feature.geometry) AS intersects
  INTO nearest
  FROM evidence_pack_geopackage_features feature
  WHERE feature.organization_id = org_id
    AND lower(feature.layer_name) = 'naturschutzgebiete'
  ORDER BY target <-> feature.geometry
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT
      'unavailable_no_evidence'::text,
      'No GeoPackage evidence layer ''naturschutzgebiete'' is available.'::text,
      NULL::integer,
      NULL::bigint,
      NULL::text,
      NULL::text,
      now();
    RETURN;
  END IF;

  distance_km := round((nearest.distance_m::numeric / 1000.0), 2);

  IF nearest.intersects OR nearest.distance_m <= 5000 THEN
    RETURN QUERY SELECT
      'high'::text,
      format(
        'High risk: intersects or is within 5 km of %s (%s km).',
        nearest.feature_name,
        distance_km::text
      ),
      round(nearest.distance_m)::integer,
      nearest.id::bigint,
      nearest.layer_name::text,
      nearest.feature_name::text,
      now();
  ELSIF nearest.distance_m <= 20000 THEN
    RETURN QUERY SELECT
      'medium'::text,
      format(
        'Medium risk: within 20 km of %s (%s km).',
        nearest.feature_name,
        distance_km::text
      ),
      round(nearest.distance_m)::integer,
      nearest.id::bigint,
      nearest.layer_name::text,
      nearest.feature_name::text,
      now();
  ELSE
    RETURN QUERY SELECT
      'low'::text,
      format(
        'Low risk: nearest protected area %s is %s km away.',
        nearest.feature_name,
        distance_km::text
      ),
      round(nearest.distance_m)::integer,
      nearest.id::bigint,
      nearest.layer_name::text,
      nearest.feature_name::text,
      now();
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION apply_farmer_deforestation_risk()
RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE
  result record;
BEGIN
  SELECT * INTO result
  FROM compute_deforestation_risk_for_geometry(
    NEW.organization_id,
    CASE
      WHEN NEW.latitude IS NULL OR NEW.longitude IS NULL THEN NULL
      ELSE ST_SetSRID(ST_MakePoint(NEW.longitude, NEW.latitude), 4326)
    END
  );

  NEW.deforestation_risk = result.risk;
  NEW.deforestation_risk_reason = result.reason;
  NEW.deforestation_risk_distance_m = result.distance_m;
  NEW.deforestation_risk_feature_id = result.feature_id;
  NEW.deforestation_risk_feature_layer = result.feature_layer;
  NEW.deforestation_risk_feature_name = result.feature_name;
  NEW.deforestation_risk_updated_at = result.evaluated_at;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION apply_plot_deforestation_risk()
RETURNS trigger LANGUAGE plpgsql
AS $$
DECLARE
  result record;
BEGIN
  SELECT * INTO result
  FROM compute_deforestation_risk_for_geometry(NEW.organization_id, NEW.polygon);

  NEW.deforestation_risk = result.risk;
  NEW.deforestation_risk_reason = result.reason;
  NEW.deforestation_risk_distance_m = result.distance_m;
  NEW.deforestation_risk_feature_id = result.feature_id;
  NEW.deforestation_risk_feature_layer = result.feature_layer;
  NEW.deforestation_risk_feature_name = result.feature_name;
  NEW.deforestation_risk_updated_at = result.evaluated_at;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS farmers_deforestation_risk ON farmers;
CREATE TRIGGER farmers_deforestation_risk
  BEFORE INSERT OR UPDATE OF organization_id, latitude, longitude
  ON farmers
  FOR EACH ROW EXECUTE FUNCTION apply_farmer_deforestation_risk();

DROP TRIGGER IF EXISTS plots_deforestation_risk ON plots;
CREATE TRIGGER plots_deforestation_risk
  BEFORE INSERT OR UPDATE OF organization_id, polygon
  ON plots
  FOR EACH ROW EXECUTE FUNCTION apply_plot_deforestation_risk();

UPDATE farmers AS farmer
SET (
  deforestation_risk,
  deforestation_risk_reason,
  deforestation_risk_distance_m,
  deforestation_risk_feature_id,
  deforestation_risk_feature_layer,
  deforestation_risk_feature_name,
  deforestation_risk_updated_at
) = (
  SELECT
    risk.risk,
    risk.reason,
    risk.distance_m,
    risk.feature_id,
    risk.feature_layer,
    risk.feature_name,
    risk.evaluated_at
  FROM compute_deforestation_risk_for_geometry(
    farmer.organization_id,
    CASE
      WHEN farmer.latitude IS NULL OR farmer.longitude IS NULL THEN NULL
      ELSE ST_SetSRID(ST_MakePoint(farmer.longitude, farmer.latitude), 4326)
    END
  ) AS risk
);

UPDATE plots AS plot
SET (
  deforestation_risk,
  deforestation_risk_reason,
  deforestation_risk_distance_m,
  deforestation_risk_feature_id,
  deforestation_risk_feature_layer,
  deforestation_risk_feature_name,
  deforestation_risk_updated_at
) = (
  SELECT
    risk.risk,
    risk.reason,
    risk.distance_m,
    risk.feature_id,
    risk.feature_layer,
    risk.feature_name,
    risk.evaluated_at
  FROM compute_deforestation_risk_for_geometry(plot.organization_id, plot.polygon) AS risk
);
