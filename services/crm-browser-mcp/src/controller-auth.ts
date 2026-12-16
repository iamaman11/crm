// The exact MCP Access application authorizes CRM account members.
// The Worker independently checks server-created Access evidence and human identity.
const CONTROLLER_EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

// Caller headers, email strings and MCP tool parameters are never controller proof.
export interface AccessControllerEvidence {
  aud: string;
  getIdentity(): Promise<{ email?: string } | null | undefined>;
}

export async function verifiedMcpControllerEmail(
  access: AccessControllerEvidence | undefined,
  expectedAudience: string | undefined,
): Promise<string | null> {
  if (!access || !expectedAudience || access.aud !== expectedAudience) return null;
  try {
    const email = (await access.getIdentity())?.email?.trim().toLowerCase();
    return email && CONTROLLER_EMAIL.test(email) ? email : null;
  } catch {
    // Invalid, expired or unavailable Access evidence fails closed.
    return null;
  }
}
