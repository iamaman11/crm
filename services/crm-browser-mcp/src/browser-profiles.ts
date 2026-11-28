export const BROWSER_PROFILE_NAMES = [
  "rozaliya", "pollock", "pvisakp", "incognito",
] as const;

export type BrowserProfileName = typeof BROWSER_PROFILE_NAMES[number];

export interface BrowserProfileDefinition {
  workspaceId: string;
  expectedEmail?: string;
  expectedRole?: string;
}

const DEFINITIONS: Record<BrowserProfileName, BrowserProfileDefinition> = {
  rozaliya: {
    workspaceId: "a0e9c2a1-4d7b-4b2f-9e31-1d3f5a7c9b01",
    expectedEmail: "rozaliyazaleuskaya@gmail.com",
    expectedRole: "admin",
  },
  pollock: {
    workspaceId: "b1fa3d2c-5e8c-4c30-ae42-2e4a6b8d0c12",
    expectedEmail: "pollocklowrance801@gmail.com",
    expectedRole: "viewer",
  },
  pvisakp: {
    workspaceId: "c20b4e3d-6f9d-4d41-bf53-3f5b7c9e1d23",
    expectedEmail: "pvisakp@gmail.com",
  },
  incognito: {
    workspaceId: "d31c5f4e-70ae-4e52-8064-4a6c8d0f2e34",
  },
};

export function getBrowserProfile(profile: BrowserProfileName): BrowserProfileDefinition {
  return DEFINITIONS[profile];
}

export function profileWorkspaceId(profile: BrowserProfileName): string {
  return DEFINITIONS[profile].workspaceId;
}

export function profileForWorkspaceId(workspaceId: string): BrowserProfileName | undefined {
  const normalized = workspaceId.toLowerCase();
  return BROWSER_PROFILE_NAMES.find(profile => DEFINITIONS[profile].workspaceId === normalized);
}

export function isHumanBrowserProfile(profile: BrowserProfileName): boolean {
  return profile !== "incognito";
}
