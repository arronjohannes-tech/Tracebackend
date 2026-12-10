DROP TRIGGER plots_deforestation_risk ON plots;

ALTER TABLE plots
  ALTER COLUMN polygon TYPE geometry(Geometry, 4326) USING polygon::geometry(Geometry, 4326),
  ADD CONSTRAINT plots_geometry_type CHECK (GeometryType(polygon) IN ('POINT', 'POLYGON')),
  ADD CONSTRAINT plots_point_area CHECK (GeometryType(polygon) <> 'POINT' OR area_ha <= 4);

CREATE TRIGGER plots_deforestation_risk
  BEFORE INSERT OR UPDATE OF organization_id, polygon
  ON plots
  FOR EACH ROW EXECUTE FUNCTION apply_plot_deforestation_risk();

ALTER TABLE plot_geometry_versions
  ALTER COLUMN polygon TYPE geometry(Geometry, 4326) USING polygon::geometry(Geometry, 4326),
  ADD CONSTRAINT plot_versions_geometry_type CHECK (GeometryType(polygon) IN ('POINT', 'POLYGON')),
  ADD CONSTRAINT plot_versions_point_area CHECK (GeometryType(polygon) <> 'POINT' OR area_ha <= 4);

ALTER TABLE geofence_violations
  ALTER COLUMN geometry TYPE geometry(Geometry, 4326) USING geometry::geometry(Geometry, 4326),
  ADD CONSTRAINT violations_geometry_type CHECK (GeometryType(geometry) IN ('POINT', 'POLYGON'));
