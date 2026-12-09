CREATE UNIQUE INDEX IF NOT EXISTS users_organization_id_id_unique
  ON users (organization_id, id);

CREATE TABLE IF NOT EXISTS user_groups (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  group_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('equivalent', 'different')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, group_id)
);

CREATE TABLE IF NOT EXISTS user_group_members (
  organization_id uuid NOT NULL,
  group_id text NOT NULL,
  sequence_id integer NOT NULL CHECK (sequence_id > 0),
  member_key text NOT NULL,
  organization_roles user_role[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (organization_id, group_id, sequence_id, member_key),
  FOREIGN KEY (organization_id, group_id) REFERENCES user_groups(organization_id, group_id) ON DELETE CASCADE
);

DROP TRIGGER IF EXISTS user_groups_set_updated_at ON user_groups;
CREATE TRIGGER user_groups_set_updated_at
  BEFORE UPDATE ON user_groups
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE user_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_groups FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_groups_tenant_policy ON user_groups;
CREATE POLICY user_groups_tenant_policy ON user_groups
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());

ALTER TABLE user_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_group_members FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_group_members_tenant_policy ON user_group_members;
CREATE POLICY user_group_members_tenant_policy ON user_group_members
  USING (app_system_admin() OR organization_id = app_organization_id())
  WITH CHECK (app_system_admin() OR organization_id = app_organization_id());
