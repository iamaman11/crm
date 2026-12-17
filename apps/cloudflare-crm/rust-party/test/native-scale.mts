// Independent tenant-scoped scale acceptance. Uses the same compiled Worker,
// original owners and signed D1 harness; no state from native.mts is reused.
import {verifyMixedOwnerWorkload} from "./customer-data-operations-jobs.mts";
import {verifyBoundedTenantRecovery} from "./tenant-recovery.mts";
import {verifyIdentityCandidateScale} from "./identity-resolution.mts";
import {verifyRetentionPortfolioScale} from "./retention-portfolio.mts";
import {registerIndependentNativeTests} from "./native-harness.mts";

registerIndependentNativeTests("scale",async (fixture)=>{
  const {sql,rpcFetch,jwt,viewer,tenantB,sourceSha}=fixture;
  // Identity scale is independent of the legacy tenant A bounded CSV fixtures.
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)","tenant-identity-scale","Identity scale fixture");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
    "identity-scale-admin@example.test","tenant-identity-scale","admin",
    "identity-scale-viewer@example.test","tenant-identity-scale","viewer");
  await verifyIdentityCandidateScale(rpcFetch,sql,jwt("identity-scale-admin@example.test"),
    jwt("identity-scale-viewer@example.test"),viewer);
  // Independent signed tenant; preserve earlier bounded business fixtures.
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)","tenant-retention-scale","Retention portfolio scale fixture");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
    "retention-scale-admin@example.test","tenant-retention-scale","admin",
    "retention-scale-viewer@example.test","tenant-retention-scale","viewer");
  await verifyRetentionPortfolioScale({dispatch:rpcFetch,sql,
    admin:jwt("retention-scale-admin@example.test"),viewer:jwt("retention-scale-viewer@example.test"),tenantB});
  const tenant="tenant-wave11d-mixed",adminEmail="wave11d-mixed-admin@example.test",viewerEmail="wave11d-mixed-viewer@example.test";
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",tenant,"W11D mixed workload");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
    adminEmail,tenant,"admin",viewerEmail,tenant,"viewer");
  await verifyMixedOwnerWorkload({dispatch:rpcFetch,sql,admin:jwt(adminEmail),viewer:jwt(viewerEmail),tenantB,tenant,adminEmail,sourceSha});
  await verifyBoundedTenantRecovery(fixture);
  const scaleTenant="tenant-wave11d-scale",scaleAdmin="wave11d-scale-admin@example.test",scaleViewer="wave11d-scale-viewer@example.test";
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",scaleTenant,"W11D local scale workload");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
    scaleAdmin,scaleTenant,"admin",scaleViewer,scaleTenant,"viewer");
  await verifyMixedOwnerWorkload({dispatch:rpcFetch,sql,admin:jwt(scaleAdmin),viewer:jwt(scaleViewer),
    tenantB,tenant:scaleTenant,adminEmail:scaleAdmin,sourceSha,profile:"local-scale-v1"});
});
