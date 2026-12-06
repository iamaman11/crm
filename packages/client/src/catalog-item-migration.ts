import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { CatalogItemMigrationProfileSchema, CreateCatalogItemRequestSchema } from "../gen/crm/catalog/v2/catalog_pb";
import type { CatalogItem, CreateCatalogItemRequest } from "../gen/crm/catalog/v2/catalog_pb";

export function exportCatalogItemProfile(items: CatalogItem[]): string {
  return toJsonString(CatalogItemMigrationProfileSchema,
    create(CatalogItemMigrationProfileSchema, { profileVersion: 1, items }), { prettySpaces: 2 });
}

export function parseCatalogItemProfile(source: string): CatalogItem[] {
  const profile = fromJsonString(CatalogItemMigrationProfileSchema, source);
  if (profile.profileVersion !== 1 || profile.items.length === 0) {
    throw new Error("Unsupported or empty catalog migration profile");
  }
  const ids = new Set<string>();
  const versions = new Set<string>();
  const skus = new Set<string>();
  for (const item of profile.items) {
    if (!item.itemId || !item.versionId || item.versionNumber < 1n || !item.sku ||
        ids.has(item.itemId) || versions.has(item.versionId) || skus.has(item.sku)) {
      throw new Error("Catalog migration profile contains missing or duplicate identities");
    }
    ids.add(item.itemId);
    versions.add(item.versionId);
    skus.add(item.sku);
  }
  return profile.items;
}

export async function catalogItemImportRequest(item: CatalogItem): Promise<CreateCatalogItemRequest> {
  const bytes = new TextEncoder().encode(JSON.stringify([item.itemId, item.versionId]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const key = "catalog-import-v1-" + Array.from(new Uint8Array(digest),
    byte => byte.toString(16).padStart(2, "0")).join("");
  return create(CreateCatalogItemRequestSchema, {
    itemId: item.itemId, versionId: item.versionId, kind: item.kind, sku: item.sku,
    name: item.name, description: item.description, category: item.category,
    family: item.family, unit: item.unit, lifecycle: item.lifecycle,
    ...(item.serviceTerms ? { serviceTerms: item.serviceTerms } : {}),
    ...(item.costSchedule ? { costSchedule: item.costSchedule } : {}),
    precondition: { idempotencyKey: key }
  });
}
