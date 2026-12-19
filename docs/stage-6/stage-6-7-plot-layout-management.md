# VIYAAN AI — Plot & Project Layout Management Guide

**Stage:** 6.7 Phase F  
**Core Principle:** The `properties` record is always the single authoritative business entity. Layout polygons link directly to `property_id` inside `property_geometry` — never creating a second conflicting plot database.

---

## 1. Inspected NOVA Layout Assets on Disk
- **5 Raster PNG Layouts in `public/layouts/`:**
  - `kng_pudur_option_03_layout.png` (4.20 MB)
  - `nova_diya_gardens_layout.png` (1.00 MB)
  - `proj_nova_edens_layout_1787283289969.png` (952 KB)
  - `vasantham_avenue_floor_plan.png` (874 KB)
  - `nova_ncr_subdivision_layout.png` (226 KB)
- **6 PDFs in Project Root:** `Layout Scheme Plan - Option 03.pdf`, `SUB-DIVISION PLAN-Model.ALL (10).pdf`, `VASANTHAM AVENUE - FLOOR PLAN(1) (2).pdf`, plus 3 project brochures.
- **CAD / Vector Files (`.dwg` / `.dxf`):** **None present.** All NOVA layouts therefore use controlled manual raster/PDF calibration and validated polygons. Uncalibrated layouts are explicitly labeled `UNCALIBRATED` and never presented as legal survey maps.

---

## 2. Server-Side Geometry Validation (`server/services/plotGeometryValidator.ts`)
Every `POST /api/crm/properties/:id/geometry` write executes deterministic server-side validation before persistence:
1. **Vertex Validity:** Requires ≥ 3 finite `[x, y]` coordinate pairs and non-degenerate area (`>= 4 px²`).
2. **Canvas Bounds Check:** Rejects any vertex lying outside the layout `viewbox`.
3. **Self-Intersection Guard:** Rejects self-intersecting polygon edges.
4. **Sibling Overlap Detection:** Compares the proposed polygon against all active sibling plots on the same layout (allowing shared borders within 1px tolerance while rejecting interior overlaps with the exact conflicting plot number(s)).
5. **Project Ownership Integrity:** Rejects linking a property to a layout belonging to another project or another organization.

---

## 3. Raster & Polygon Calibration (`PUT /api/crm/layouts/:id/calibration`)
- Supports setting reference distance (`FEET` or `METERS`), reference points `A` and `B`, computed `unitsPerPixel`, orientation degrees, and explicit `calibrationStatus` (`UNCALIBRATED` | `CALIBRATED` | `APPROVED`).
- Persisted cleanly in `layouts.calibration_json` (SQLite Migration 026 / PostgreSQL Migration 0020) with full audit logging.
- `LayoutMapperTool.tsx` renders both raster `layout.image_url` PNGs and `layout.svg_content`, allows multi-vertex polygon drawing or rectangle quick-place, displays honest calibration badges, and surfaces server-side validation errors clearly.

---

## 4. Safe Plot Archival, Restoration & Deletion Protection
- **Archive (`POST /api/crm/properties/:id/archive`):** Soft-archives property (`is_archived = 1`) preserving all purchases, geometry, and audit logs.
- **Restore (`POST /api/crm/properties/:id/restore`):** Restores an archived property after verifying no active duplicate `property_number` exists in the project (`409 DUPLICATE_PLOT_NUMBER`).
- **Safe Permanent Deletion (`DELETE /api/crm/properties/:id`, `ADMIN` only):**
  - Checks dependent records across `customer_purchases`, `inventory_status_history`, `property_matching_runs`, and non-available business statuses (`BOOKED`, `REGISTERED`, `SOLD`).
  - **Refuses physical deletion with HTTP `409 DEPENDENT_RECORDS_EXIST`** whenever dependent business history exists (directing the admin to archive instead).
  - Requires explicit confirmation (`DELETE <PLOT_NUMBER>`) and logs an immutable `SAFE_DELETE` audit record when zero dependents exist.

---

## 5. Layout Versioning & Safe Rollback
- Draft uploads never overwrite an active `PUBLISHED` layout.
- `POST /api/crm/projects/:projectId/layouts/:layoutId/rollback` safely restores a prior layout version inside a database transaction (`is_active = 1, status = 'PUBLISHED'`, archiving the replaced version without deleting it) and records a `ROLLBACK_LAYOUT_VERSION` audit entry.
