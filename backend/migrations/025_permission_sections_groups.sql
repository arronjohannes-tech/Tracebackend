ALTER TABLE role_permissions DROP CONSTRAINT IF EXISTS role_permissions_section_check;
ALTER TABLE role_permissions ADD CONSTRAINT role_permissions_section_check
  CHECK (section IN (
    'overview','suppliers','farmers','plots','shipments','risk','dds','guide',
    'partner-groups','product-groups','users','roles','user-groups','user-business'
  ));
