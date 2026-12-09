CREATE TABLE assigned_partner_completions (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  plot_id uuid NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id, shipment_id, supplier_id),
  FOREIGN KEY (organization_id, shipment_id) REFERENCES shipments(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, supplier_id) REFERENCES suppliers(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, plot_id) REFERENCES plots(organization_id, id) ON DELETE RESTRICT
);

ALTER TABLE assigned_partner_completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE assigned_partner_completions FORCE ROW LEVEL SECURITY;
CREATE POLICY assigned_partner_completions_tenant ON assigned_partner_completions
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());
