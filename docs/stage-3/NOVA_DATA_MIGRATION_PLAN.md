# NOVA data migration plan

## Objective

Create one organization representing the existing NOVA business and associate all existing NOVA records without changing their IDs, project-property relationships, publication state, history or customer-facing URLs. This document is a plan only.

## Safe sequence

1. Inventory actual production PostgreSQL schema/data, RLS/bucket state, row counts and foreign-key integrity in a read-only staging exercise. Reconcile known SQLite/Supabase divergence before tenant changes.
2. Take verified database and object-storage backups; record restore procedure and checksum/count baselines. Freeze destructive maintenance tasks, not ordinary read access, during cutover window.
3. Add new organization/membership/role tables and nullable `organization_id` columns using PostgreSQL additive migrations. Do not modify the existing SQLite production mirror as the authoritative migration mechanism.
4. Insert one NOVA organization and initial memberships mapped from current active users. Preserve users/credentials and legacy roles until policy cutover.
5. Backfill every classified organization-owned row with the NOVA organization ID in ordered, transactional batches: projects first; project children; import/audit/enquiry/source/cache records. Validate every child matches its parent organization. Backfill direct IDs for rows whose project can be null using a documented ownership rule.
6. Add indexes, tenant-aware uniqueness and cross-tenant FK protections. Run reconciliation checks: prior count = NOVA-owned count for each legacy table, no null/mismatched ownership, unchanged legacy IDs, unchanged public published output snapshots.
7. Deploy tenant-aware code in compatibility/shadow mode resolving all existing NOVA routes/session traffic to the NOVA organization. Compare legacy vs tenant-scoped reads and block any mismatch.
8. Enable/force RLS only after application role/policy integration tests pass. Cut reads/writes to direct PostgreSQL tenant repositories, then decommission write-through SQLite synchronization under a separately approved change.

## Rollback

Before RLS enforcement/cutover, additive columns and NOVA ownership mappings can be left unused while application code rolls back. Do not delete organization or backfilled values as a first rollback action. After RLS enablement, rollback must restore a tested policy/application release pair or temporarily use tightly controlled maintenance access; an application rollback alone could cause outage. Object storage migration should copy/version assets, retain originals, and roll back pointers—not delete blobs.

## Open decisions

Define whether public URLs remain on NOVA host with global-looking slugs or transition to organization workspace/custom domain routes; choose deployment maintenance window/RPO; confirm how historical audit rows with absent/invalid project reference are assigned; and establish a direct PostgreSQL migration/repository plan before schema execution.
