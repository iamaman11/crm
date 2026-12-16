// Independent tenant-scoped scale acceptance. Uses the same compiled Worker,
// original owners and signed D1 harness; no state from native.mts is reused.
import {verifyIdentityCandidateScale} from "./identity-resolution.mts";
import {verifyRetentionPortfolioScale} from "./retention-portfolio.mts";
import {registerIndependentNativeTests} from "./native-harness.mts";

registerIndependentNativeTests("scale",async ({sql,rpcFetch,jwt,viewer,tenantB})=>{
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
});
