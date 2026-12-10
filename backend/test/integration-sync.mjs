
import { initdb, postgres, pg_ctl } from "@embedded-postgres/windows-x64";
import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile, unlink } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import net from "node:net";
import assert from "node:assert/strict";
import pg from "pg";
import { versionMatches } from "../src/domain/sync.ts";
import { createDocumentService } from "../src/services/document-service.ts";
import { applyPlot, completeAssignedPartner } from "../src/repositories/sync-repository.ts";
import { listAssignedShipments } from "../src/repositories/shipment-repository.ts";
const root=path.resolve(".test-runtime",randomUUID()),data=path.join(root,"database"),password=randomBytes(24).toString("hex"),pw=path.join(root,"password");
await mkdir(root,{recursive:true});await writeFile(pw,password);
const listener=net.createServer();await new Promise(resolve=>listener.listen(0,"127.0.0.1",resolve));
const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
function run(file,args){return new Promise((resolve,reject)=>{const child=spawn(file,args,{windowsHide:true,stdio:["ignore","pipe","pipe"]});let output="";child.stdout.on("data",chunk=>output+=chunk);child.stderr.on("data",chunk=>output+=chunk);child.on("error",reject);child.on("close",code=>code===0?resolve():reject(new Error(output)));});}
let server;let a,b,c;
try {
 await run(initdb,["-D",data,"-U","postgres","--pwfile="+pw,"--auth=scram-sha-256","--encoding=UTF8","--locale=C"]);
 await unlink(pw);
 server=spawn(postgres,["-D",data,"-h","127.0.0.1","-p",String(port)],{windowsHide:true,stdio:"ignore"});
 const options={host:"127.0.0.1",port,user:"postgres",password,database:"postgres"};
 for(let i=0;i<100;i++){const probe=new pg.Client(options);try{await probe.connect();await probe.end();break;}catch(error){await probe.end().catch(()=>{});if(i===99)throw error;await new Promise(resolve=>setTimeout(resolve,100));}}
 a=new pg.Client(options);b=new pg.Client(options);c=new pg.Client(options);
 await Promise.all([a.connect(),b.connect(),c.connect()]);
 await a.query(`CREATE TABLE suppliers(id uuid); CREATE TABLE plots(id uuid); CREATE TABLE sync_operations(id uuid);
 CREATE TABLE sync_changes(sequence_id bigserial PRIMARY KEY,organization_id uuid NOT NULL,payload jsonb);
 CREATE TABLE documents(id uuid);`);
 await a.query(await readFile(new URL("../migrations/004_mobile_consistency.sql",import.meta.url),"utf8"));
 await a.query(`CREATE TABLE organizations(id uuid PRIMARY KEY); CREATE TABLE users(id uuid PRIMARY KEY);
 ALTER TABLE suppliers ADD COLUMN organization_id uuid;
 CREATE FUNCTION app_system_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$;
 CREATE FUNCTION app_organization_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;`);
 await a.query(await readFile(new URL("../migrations/005_supplier_invitations.sql",import.meta.url),"utf8"));
 const invitedOrg=randomUUID(),inviter=randomUUID();
 await a.query("INSERT INTO organizations(id) VALUES($1)",[invitedOrg]);
 await a.query("INSERT INTO users(id) VALUES($1)",[inviter]);
 await a.query(`INSERT INTO supplier_invitations(organization_id,legal_name,email,token_hash,expires_at,created_by)
 VALUES($1,'Coffee Union','coffee@example.com','test-hash',now()+interval '7 days',$2)`,[invitedOrg,inviter]);
 assert.equal((await a.query("SELECT legal_name FROM supplier_invitations WHERE token_hash='test-hash'")).rows[0].legal_name,"Coffee Union");
 assert.equal((await a.query("SELECT count(*)::int AS count FROM pg_policies WHERE tablename='supplier_invitations'")).rows[0].count,1);
 console.log("PASS: supplier invitation migration creates usable tenant-scoped invitation and supplier fields.");
 await a.query(`CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;
 ALTER TABLE suppliers ADD PRIMARY KEY (organization_id, id);`);
 await a.query(await readFile(new URL("../migrations/006_shipments.sql",import.meta.url),"utf8"));
 const shipmentSupplier=randomUUID();
 await a.query("INSERT INTO suppliers(id,organization_id) VALUES($1,$2)",[shipmentSupplier,invitedOrg]);
 const shipment=(await a.query(`INSERT INTO shipments(organization_id,reference,quantity_kg,supplier_id,expected_arrival,created_by)
 VALUES($1,'IMP-1',18500.5,$2,'2026-12-18',$3) RETURNING id,status,to_char(expected_arrival,'YYYY-MM-DD') AS arrival`,[invitedOrg,shipmentSupplier,inviter])).rows[0];
 assert.equal(shipment.status,"planned");assert.equal(shipment.arrival,"2026-12-18");
 await assert.rejects(a.query("INSERT INTO shipments(organization_id,reference,quantity_kg) VALUES($1,'IMP-1',5)",[invitedOrg]),/unique/);
 await assert.rejects(a.query("INSERT INTO shipments(organization_id,reference,quantity_kg,status) VALUES($1,'IMP-2',5,'lost')",[invitedOrg]),/check/);
 await assert.rejects(a.query("INSERT INTO shipments(organization_id,reference,quantity_kg) VALUES($1,'IMP-3',0)",[invitedOrg]),/check/);
 await assert.rejects(a.query("INSERT INTO shipments(organization_id,reference,quantity_kg,supplier_id) VALUES($1,'IMP-4',5,$2)",[invitedOrg,randomUUID()]),/foreign key/);
 await a.query("UPDATE shipments SET status='arrived' WHERE id=$1",[shipment.id]);
 assert.equal((await a.query("SELECT updated_at>created_at AS touched FROM shipments WHERE id=$1",[shipment.id])).rows[0].touched,true);
 await a.query("ALTER TABLE shipments ADD COLUMN customer_id uuid");
 await a.query("CREATE TABLE shipment_suppliers(organization_id uuid,shipment_id uuid,supplier_id uuid)");
 await a.query("CREATE TABLE shipment_producer_allocations(organization_id uuid,shipment_id uuid,producer_id uuid)");
 const secondSupplier=randomUUID(),foreignSupplier=randomUUID(),foreignOrg=randomUUID();
 const allocatedProducer=randomUUID(),foreignProducer=randomUUID();
 await a.query("INSERT INTO shipment_suppliers VALUES($1,$2,$3),($4,$2,$5)",
  [invitedOrg,shipment.id,secondSupplier,foreignOrg,foreignSupplier]);
 await a.query("INSERT INTO shipment_producer_allocations VALUES($1,$2,$3),($4,$2,$5)",
  [invitedOrg,shipment.id,allocatedProducer,foreignOrg,foreignProducer]);
 const reachedInsert=new Error("plot insert reached");
 const syncClient={async query(text,values){
  if(text.includes("FROM plots")) return {rows:[],rowCount:0};
  if(text.includes("INSERT INTO plots")) throw reachedInsert;
  return a.query(text,values);
 }};
 const polygon={type:"Polygon",coordinates:[[[8,50],[9,50],[9,51],[8,50]]]};
 const operation={entityId:randomUUID(),baseVersion:0,payload:{shipmentId:shipment.id,supplierId:secondSupplier}};
 const geofence={geofenceStatus:"pending",localGeofenceResult:"pending"};
 await assert.rejects(applyPlot(syncClient,invitedOrg,operation,polygon,geofence),error=>error===reachedInsert);
 await assert.rejects(applyPlot(syncClient,invitedOrg,{...operation,payload:{...operation.payload,supplierId:allocatedProducer}},polygon,geofence),
  error=>error===reachedInsert);
 await assert.rejects(applyPlot(syncClient,invitedOrg,{...operation,payload:{...operation.payload,supplierId:foreignProducer}},polygon,geofence),
  error=>error.code==="SHIPMENT_SUPPLIER_MISMATCH");
 await assert.rejects(applyPlot(syncClient,invitedOrg,{...operation,payload:{...operation.payload,supplierId:foreignSupplier}},polygon,geofence),
  error=>error.code==="SHIPMENT_SUPPLIER_MISMATCH");
 await assert.rejects(applyPlot(syncClient,foreignOrg,operation,polygon,geofence),
  error=>error.code==="SHIPMENT_NOT_AVAILABLE");
 await a.query(`ALTER TABLE suppliers ADD COLUMN name text, ADD COLUMN region text, ADD COLUMN supplier_type text;
 CREATE TABLE charges(organization_id uuid, shipment_id uuid, status text, assignment_notified_at timestamptz, agent_user_id uuid, agent_group_id text,
   producer_id uuid, farm_name text);
 CREATE TABLE user_group_members(organization_id uuid,group_id text,member_key text);
 CREATE TABLE assigned_partner_completions(organization_id uuid,user_id uuid,shipment_id uuid,supplier_id uuid,plot_id uuid,
   UNIQUE(organization_id,user_id,shipment_id,supplier_id));`);
 await a.query("UPDATE suppliers SET name='Supplier',region='Oromia',supplier_type='P' WHERE id=$1",[shipmentSupplier]);
 await a.query("INSERT INTO suppliers(id,organization_id,name,region,supplier_type) VALUES($1,$2,'Producer','Sidama','P')",[allocatedProducer,invitedOrg]);
 await a.query("INSERT INTO shipment_suppliers VALUES($1,$2,$3)",[invitedOrg,shipment.id,shipmentSupplier]);
 await a.query("INSERT INTO charges(organization_id,shipment_id,status,assignment_notified_at,agent_user_id,agent_group_id) VALUES($1,$2,'assigned',now(),$3,NULL)",[invitedOrg,shipment.id,inviter]);
 await a.query("UPDATE charges SET producer_id=$1,farm_name='Partner Farm'",[allocatedProducer]);
 const assigned=await listAssignedShipments(a,invitedOrg,inviter);
 assert.equal(assigned.length,1);
 assert.deepEqual(assigned[0].partners.map(partner=>partner.name),["Producer","Supplier"]);
 assert.equal(assigned[0].partners.find(partner=>partner.id===allocatedProducer).farmName,"Partner Farm");
 assert.equal(assigned[0].partners.find(partner=>partner.id===shipmentSupplier).farmName,null);
 await a.query(`INSERT INTO charges(organization_id,shipment_id,producer_id,farm_name)
   VALUES($1,$2,$3,'Another Farm')`,[invitedOrg,shipment.id,allocatedProducer]);
 const ambiguous=await listAssignedShipments(a,invitedOrg,inviter);
 assert.equal(ambiguous[0].partners.find(partner=>partner.id===allocatedProducer).farmName,null,
   "multiple farms must remain a user input, not an arbitrary prefill");
 assert.equal((await listAssignedShipments(a,invitedOrg,randomUUID())).length,0);
 assert.equal((await listAssignedShipments(a,foreignOrg,inviter)).length,0);
 const completedPlot=randomUUID();
 await assert.rejects(completeAssignedPartner(a,invitedOrg,randomUUID(),shipment.id,allocatedProducer,completedPlot),
  error=>error.code==="ASSIGNMENT_NOT_AVAILABLE");
 await completeAssignedPartner(a,invitedOrg,inviter,shipment.id,allocatedProducer,completedPlot);
 await completeAssignedPartner(a,invitedOrg,inviter,shipment.id,allocatedProducer,completedPlot);
 assert.deepEqual((await listAssignedShipments(a,invitedOrg,inviter))[0].partners.map(partner=>partner.name),["Supplier"]);
 await a.query("UPDATE charges SET agent_user_id=NULL,agent_group_id='agents'");
 await a.query("INSERT INTO user_group_members VALUES($1,'agents',$2)",[invitedOrg,inviter]);
 assert.equal((await listAssignedShipments(a,invitedOrg,inviter)).length,1);
 await a.query("UPDATE charges SET status='completed'");
 assert.equal((await listAssignedShipments(a,invitedOrg,inviter)).length,0);
 await a.query("DROP TABLE assigned_partner_completions");
 assert.equal((await a.query("DELETE FROM shipments WHERE id=$1 RETURNING id",[shipment.id])).rowCount,1);
 assert.equal((await a.query("SELECT count(*)::int AS count FROM pg_policies WHERE tablename='shipments'")).rows[0].count,1);
 console.log("PASS: shipments migration enforces uniqueness, status, quantity and supplier integrity.");
 await a.query(await readFile(new URL("../migrations/007_copernicus_process.sql",import.meta.url),"utf8"));
 await a.query("INSERT INTO organization_copernicus_process_config(organization_id,enabled,client_id_ciphertext,client_secret_ciphertext,settings) VALUES($1,true,'v1:a','v1:b','{\"dataset\":\"sentinel-2-l2a\"}')",[invitedOrg]);
 const copernicus=(await a.query("SELECT enabled,settings->>'dataset' AS dataset,updated_at>=created_at AS touched FROM organization_copernicus_process_config WHERE organization_id=$1",[invitedOrg])).rows[0];
 assert.equal(copernicus.enabled,true);assert.equal(copernicus.dataset,"sentinel-2-l2a");
 await assert.rejects(a.query("INSERT INTO organization_copernicus_process_config(organization_id) VALUES($1)",[invitedOrg]),/duplicate key|unique/);
 assert.equal((await a.query("SELECT count(*)::int AS count FROM pg_policies WHERE tablename='organization_copernicus_process_config'")).rows[0].count,1);
 assert.equal((await a.query("SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE relname='organization_copernicus_process_config'")).rows[0].forced,true);
 console.log("PASS: Copernicus Process migration stores one tenant-scoped configuration per organization.");
 const org=randomUUID();
 await a.query("BEGIN");
 const first=(await a.query("INSERT INTO sync_changes(organization_id,payload) VALUES($1,'{}') RETURNING sequence_id",[org])).rows[0].sequence_id;
 await b.query("BEGIN");
 let finished=false;
 const secondPromise=b.query("INSERT INTO sync_changes(organization_id,payload) VALUES($1,'{}') RETURNING sequence_id",[org]).then(result=>{finished=true;return result.rows[0].sequence_id;});
 for(let i=0;i<100;i++){const lock=await c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'",[b.processID]);if(lock.rows[0].n>0)break;if(i===99)throw new Error("Writer did not wait for tenant lock.");await new Promise(resolve=>setTimeout(resolve,20));}
 assert.equal(finished,false);
 assert.equal((await c.query("SELECT count(*)::int AS n FROM sync_changes")).rows[0].n,0);
 await a.query("COMMIT");
 const second=await secondPromise;
 assert.ok(BigInt(second)>BigInt(first));
 assert.equal((await c.query("SELECT sequence_id FROM sync_changes")).rows.length,1);
 await b.query("COMMIT");
 assert.equal((await c.query("SELECT sequence_id FROM sync_changes WHERE sequence_id>$1",[first])).rows[0].sequence_id,second);
 console.log("PASS: later writer waits until earlier tenant transaction commits; cursor sees both changes.");
 await a.query("BEGIN");const rolled=(await a.query("INSERT INTO sync_changes(organization_id,payload) VALUES($1,'{}') RETURNING sequence_id",[org])).rows[0].sequence_id;await a.query("ROLLBACK");
 const next=(await c.query("INSERT INTO sync_changes(organization_id,payload) VALUES($1,'{}') RETURNING sequence_id",[org])).rows[0].sequence_id;
 assert.ok(BigInt(next)>BigInt(rolled));
 assert.equal((await c.query("SELECT count(*)::int AS n FROM sync_changes")).rows[0].n,3);
 console.log("PASS: rollback gaps do not lose committed changes.");
 assert.equal(versionMatches(2,1),false);assert.equal(versionMatches(2,2),true);
 console.log("PASS: server revision comparison rejects stale edits independently of device time.");
 await a.query(`ALTER TABLE plots ADD COLUMN organization_id uuid, ADD PRIMARY KEY(organization_id,id);
 ALTER TABLE organizations ADD COLUMN active boolean NOT NULL DEFAULT true;
 ALTER TABLE users ADD COLUMN organization_id uuid, ADD COLUMN role text NOT NULL DEFAULT 'field_agent',
   ADD COLUMN assigned_roles text[] NOT NULL DEFAULT ARRAY['field_agent'], ADD COLUMN token_version integer NOT NULL DEFAULT 1,
   ADD COLUMN active boolean NOT NULL DEFAULT true, ADD COLUMN deleted_at timestamptz;
 ALTER TABLE documents ADD PRIMARY KEY(id), ADD COLUMN organization_id uuid, ADD COLUMN storage_key text,
   ADD COLUMN file_name text, ADD COLUMN mime_type text, ADD COLUMN byte_size bigint,
   ADD COLUMN status text NOT NULL DEFAULT 'pending', ADD COLUMN upload_token_hash text,
   ADD COLUMN idempotency_key text, ADD COLUMN created_by uuid, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
   ADD COLUMN sha256 text;
 CREATE TABLE role_permissions(organization_id uuid, role text, section text, can_read boolean, can_write boolean);
 CREATE TABLE audit_logs(organization_id uuid, actor_user_id uuid, action text, resource_type text,
   resource_id uuid, ip inet, user_agent text, details jsonb);`);
 await a.query(await readFile(new URL("../migrations/018_plot_region.sql",import.meta.url),"utf8"));
 await a.query(await readFile(new URL("../migrations/019_document_plot.sql",import.meta.url),"utf8"));
 await a.query("CREATE UNIQUE INDEX shipments_org_id_test_idx ON shipments(organization_id,id)");
 await a.query(await readFile(new URL("../migrations/030_assigned_partner_completions.sql",import.meta.url),"utf8"));
 assert.equal((await a.query("SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE relname='assigned_partner_completions'")).rows[0].forced,true);
 const owner=randomUUID(), plotId=randomUUID(), otherOrg=randomUUID(), otherPlot=randomUUID();
 await a.query("INSERT INTO organizations(id) VALUES($1)",[otherOrg]);
 await a.query("INSERT INTO users(id,organization_id) VALUES($1,$2)",[owner,invitedOrg]);
 await a.query("INSERT INTO plots(id,organization_id,region) VALUES($1,$2,'Oromia'),($3,$4,'Sidama')",[plotId,invitedOrg,otherPlot,otherOrg]);
 assert.equal((await a.query("SELECT region FROM plots WHERE id=$1",[plotId])).rows[0].region,"Oromia");
 await assert.rejects(a.query("INSERT INTO documents(id,organization_id,plot_id) VALUES($1,$2,$3)",[randomUUID(),invitedOrg,otherPlot]),/foreign key/);
 const documentPool=new pg.Pool(options);
 const files=new Map();
 const objectStore={async put(key,bytes){files.set(key,bytes)},async get(key){return files.get(key)},
   async size(key){return files.get(key)?.length ?? 0},async presignGet(){return null}};
 const service=createDocumentService(documentPool,{JWT_SECRET:"integration-secret",PUBLIC_BASE_URL:"https://example.test"},objectStore);
 const auth={userId:owner,organizationId:invitedOrg,role:"field_agent",tokenVersion:1};
 const audit={ip:"127.0.0.1",headers:{}};
 try {
  const upload=await service.initiate(auth,audit,{fileName:"plot.pdf",mimeType:"application/pdf",size:3,plotId},"test-upload-key");
  assert.deepEqual(await service.listForPlot(auth,plotId),[]);
  await service.content(upload.documentId,upload.headers["X-Upload-Token"],Buffer.from("pdf"));
  await service.complete(auth,audit,upload.documentId);
  const documents=await service.listForPlot(auth,plotId);
  assert.equal(documents.length,1);assert.equal(documents[0].plotId,plotId);
  assert.equal((await service.download(auth,upload.documentId)).bytes.toString(),"pdf");
  await assert.rejects(service.listForPlot(auth,otherPlot),/not found/i);
  await assert.rejects(service.initiate(auth,audit,{fileName:"plot.pdf",mimeType:"application/pdf",size:3,plotId:otherPlot},"test-upload-key"),/metadata differs/i);
 } finally { await documentPool.end(); }
 console.log("PASS: migrations 018-019 and document upload, completion, tenant isolation and retrieval on real PostgreSQL.");
 await a.query(`CREATE SCHEMA migration_prerequisites;
 SET search_path TO migration_prerequisites, public;
 CREATE TYPE user_role AS ENUM ('field_agent');
 CREATE TABLE organizations(id uuid PRIMARY KEY);
 CREATE TABLE users(id uuid PRIMARY KEY, organization_id uuid REFERENCES organizations(id));
 CREATE TABLE suppliers(id uuid, organization_id uuid, PRIMARY KEY(organization_id,id));
 CREATE TABLE shipments(id uuid, organization_id uuid, PRIMARY KEY(organization_id,id));
 CREATE TABLE role_permissions(section text);`);
 await a.query(await readFile(new URL("../migrations/026a_charge_assignment_prerequisites.sql",import.meta.url),"utf8"));
 await a.query(await readFile(new URL("../migrations/027_charges.sql",import.meta.url),"utf8"));
 const groupOrg=randomUUID(), groupUser=randomUUID(), groupShipment=randomUUID();
 await a.query("INSERT INTO organizations VALUES($1)",[groupOrg]);
 await a.query("INSERT INTO users VALUES($1,$2)",[groupUser,groupOrg]);
 await a.query("INSERT INTO shipments VALUES($1,$2)",[groupShipment,groupOrg]);
 await a.query("INSERT INTO user_groups(organization_id,group_id,mode) VALUES($1,'agents','different')",[groupOrg]);
 await a.query("INSERT INTO user_group_members(organization_id,group_id,sequence_id,member_key,organization_roles) VALUES($1,'agents',1,$2,$3::user_role[])",[groupOrg,groupUser,["field_agent"]]);
 await a.query("INSERT INTO charges(organization_id,shipment_id,farm_name,quantity_kg,created_by,agent_group_id) VALUES($1,$2,'Farm',1,$3,'agents')",[groupOrg,groupShipment,groupUser]);
 assert.equal((await a.query("SELECT count(*)::int AS count FROM user_group_members WHERE member_key=$1",[groupUser])).rows[0].count,1);
 assert.equal((await a.query("SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE oid='user_group_members'::regclass")).rows[0].forced,true);
 await a.query("SET search_path TO public");
 console.log("PASS: assignment prerequisites and migration 027 create usable tenant-scoped groups and charges.");
 console.log("PostGIS and full schema migration not covered; isolated minimal tables used.");
} finally {
 await Promise.allSettled([a?.query("ROLLBACK"),b?.query("ROLLBACK")]);
 await Promise.allSettled([a?.end(),b?.end(),c?.end()]);
 if(server) await run(pg_ctl,["-D",data,"-m","fast","-w","stop"]).catch(()=>server.kill());
}
