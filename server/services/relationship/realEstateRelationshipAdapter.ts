import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { customerProjectBookingService } from './customerProjectBookingService.ts';
import {
  RelationshipCatalogDetailDto,
  RelationshipDocumentDto,
  RelationshipDomainContext,
  RelationshipPublicMessageDto,
  RelationshipPurchaseDto,
  RelationshipSpaceDomainAdapter,
  RelationshipUpdateDto,
} from './types.ts';

function parsePaymentMilestonesSafe(raw: unknown, allowAmounts: boolean) {
  let list: any[] = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {}
  }
  return list.slice(0, 25).map((m: any, idx: number) => ({
    id: String(m?.id || `pms_${idx + 1}`),
    label: String(m?.label || m?.title || 'Milestone'),
    dueDate: m?.dueDate ? String(m.dueDate) : null,
    status: (['PAID', 'OVERDUE', 'WAIVED'].includes(String(m?.status || '').toUpperCase())
      ? String(m.status).toUpperCase()
      : 'PENDING') as 'PENDING' | 'PAID' | 'OVERDUE' | 'WAIVED',
    amount: allowAmounts && m?.amount !== undefined && m?.amount !== null ? Number(m.amount) : null,
  }));
}

function mapPurchaseRowToDto(r: any): RelationshipPurchaseDto {
  const unitLabel = r.unit_number_raw || r.property_number_raw || r.unit_number || null;
  const purchaseRef = r.purchase_reference ? String(r.purchase_reference) : null;
  const showAmount = Boolean(r.show_amount_to_customer === true || r.show_amount_to_customer === 1);
  // Fixed bug: canonical column is `transaction_status` (preserved fallback for legacy aliases)
  const resolvedStatus = String(r.transaction_status || r.purchase_status || r.status || 'RECORDED');
  return {
    id: String(r.id),
    referenceLabel: unitLabel ? `Unit ${unitLabel}` : purchaseRef || `Record ${String(r.id).slice(-6)}`,
    purchaseReference: purchaseRef,
    projectId: r.project_id ? String(r.project_id) : null,
    projectOrGroupName: String(r.project_name_raw || r.project_name || 'Project'),
    itemLabel: unitLabel ? String(unitLabel) : null,
    category: r.property_type ? String(r.property_type) : null,
    status: resolvedStatus,
    purchaseDate: r.purchase_date ? String(r.purchase_date).slice(0, 10) : null,
    amount: r.amount !== null && r.amount !== undefined ? Number(r.amount) : null,
    currency: String(r.currency || 'INR'),
    paymentStatus: r.payment_status ? String(r.payment_status) : null,
    paymentMilestones: parsePaymentMilestonesSafe(r.payment_milestones_json, showAmount),
    registrationStatus: r.registration_status ? String(r.registration_status) : null,
    showAmountToCustomer: showAmount,
    // STRICT PRIVACY: only `customer_notes` is customer-visible; existing `notes` remains internal-only!
    customerNotes: r.customer_notes ? String(r.customer_notes) : null,
  };
}

/**
 * Real-Estate implementation of RelationshipSpaceDomainAdapter.
 * Uses strict field allowlists:
 * - Only returns the customer's own purchases/bookings and linked published projects/layouts.
 * - Only returns PUBLIC messages (explicitly excludes INTERNAL_NOTE and staff emails/credentials).
 * - Never exposes internal margins, cost sheets, or other customers' data.
 */
export const realEstateRelationshipAdapter: RelationshipSpaceDomainAdapter = {
  industry: 'real_estate',
  adapterId: 'real-estate-relationship-adapter',

  async loadVerifiedDomainData(ctx: RelationshipDomainContext) {
    const purchasesAndBookings: RelationshipPurchaseDto[] = [];
    const relevantItems: RelationshipCatalogDetailDto[] = [];
    const updates: RelationshipUpdateDto[] = [];
    const authorizedDocuments: RelationshipDocumentDto[] = [];
    const communicationHistory: RelationshipPublicMessageDto[] = [];

    const projectIds = new Set<string>();
    const propertyIds = new Set<string>();

    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { readOnly: true, tenantContext: { organizationId: ctx.organizationId, source: 'system' } },
        async db => {
        const pRes = await db.query<any>(
          `SELECT * FROM customer_purchases
           WHERE organization_id = $1::uuid AND customer_id = $2
           ORDER BY COALESCE(purchase_date::timestamptz, created_at) DESC LIMIT 50`,
          [ctx.organizationId, ctx.customerId]
        );
        for (const r of pRes.rows) {
          if (r.archived_at) continue;
          if (r.project_id) projectIds.add(String(r.project_id));
          if (r.property_id) propertyIds.add(String(r.property_id));
          purchasesAndBookings.push(mapPurchaseRowToDto(r));
        }

        const bRes = await db.query<any>(
          `SELECT h.id, h.project_id, h.property_id, h.new_status, h.new_price, h.occurred_at,
                  p.property_number, p.property_type, pr.name AS project_name, pr.location, pr.city
           FROM inventory_status_history h
           JOIN properties p ON p.id = h.property_id AND p.organization_id = h.organization_id
           JOIN projects pr ON pr.id = h.project_id AND pr.organization_id = h.organization_id
           WHERE h.organization_id = $1 AND h.new_owner_customer_id = $2
           ORDER BY h.occurred_at DESC LIMIT 30`,
          [ctx.organizationId, ctx.customerId]
        );
        for (const r of bRes.rows) {
          if (r.project_id) projectIds.add(String(r.project_id));
          if (r.property_id) propertyIds.add(String(r.property_id));
          if (!purchasesAndBookings.some(p => p.itemLabel === r.property_number && p.projectOrGroupName === r.project_name)) {
            purchasesAndBookings.push({
              id: String(r.id),
              referenceLabel: `Unit ${r.property_number}`,
              projectOrGroupName: String(r.project_name || 'Project'),
              itemLabel: String(r.property_number),
              category: r.property_type ? String(r.property_type) : null,
              status: String(r.new_status || 'BOOKED'),
              purchaseDate: r.occurred_at ? String(r.occurred_at) : null,
              amount: r.new_price !== null && r.new_price !== undefined ? Number(r.new_price) : null,
            });
          }
        }

        if (projectIds.size > 0) {
          const ids = Array.from(projectIds);
          const projRes = await db.query<any>(
            `SELECT id, name, project_type, location, city, status FROM projects WHERE organization_id = $1 AND id = ANY($2::text[])`,
            [ctx.organizationId, ids]
          );
          for (const pr of projRes.rows) {
            relevantItems.push({
              id: String(pr.id),
              title: String(pr.name),
              groupName: String(pr.name),
              location: pr.location ? String(pr.location) : null,
              city: pr.city ? String(pr.city) : null,
              category: pr.project_type ? String(pr.project_type) : null,
              status: String(pr.status || 'ACTIVE'),
              attributes: {},
            });
          }

          const layRes = await db.query<any>(
            `SELECT l.id, l.name, l.image_url, l.published_at, pr.name AS project_name
             FROM layouts l
             JOIN projects pr ON pr.id = l.project_id
             WHERE pr.organization_id = $1 AND l.project_id = ANY($2::text[]) AND l.status = 'PUBLISHED' AND pr.is_published = TRUE
             ORDER BY l.published_at DESC LIMIT 20`,
            [ctx.organizationId, ids]
          );
          for (const l of layRes.rows) {
            if (!l.image_url) continue;
            authorizedDocuments.push({
              id: String(l.id),
              title: String(l.name || 'Published Layout Plan'),
              documentType: 'PUBLISHED_LAYOUT',
              projectOrGroupName: l.project_name ? String(l.project_name) : null,
              url: String(l.image_url),
              publishedAt: l.published_at ? String(l.published_at) : null,
            });
          }
        }

        // Public communication history ONLY (visibility = 'PUBLIC', never INTERNAL_NOTE or staff emails)
        const msgRes = await db.query<any>(
          `SELECT m.id, m.conversation_id, c.subject, m.sender_type, m.body_text, m.created_at
           FROM connect_messages m
           JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id
           WHERE m.organization_id = $1 AND c.customer_id = $2 AND m.visibility = 'PUBLIC'
           ORDER BY m.created_at DESC LIMIT 30`,
          [ctx.organizationId, ctx.customerId]
        );
        for (const m of msgRes.rows) {
          communicationHistory.push({
            id: String(m.id),
            conversationId: String(m.conversation_id),
            subject: String(m.subject || 'Support Conversation'),
            senderRole: String(m.sender_type).toUpperCase() === 'CUSTOMER' ? 'CUSTOMER' : 'TEAM',
            bodyText: String(m.body_text || ''),
            createdAt: String(m.created_at),
          });
        }
      });
    } else {
      const db = getDb();
      const pRows = db
        .prepare(
          `SELECT * FROM customer_purchases
           WHERE organization_id = ? AND customer_id = ?
           ORDER BY COALESCE(purchase_date, created_at) DESC LIMIT 50`
        )
        .all(ctx.organizationId, ctx.customerId) as any[];
      for (const r of pRows) {
        if (r.archived_at) continue;
        if (r.project_id) projectIds.add(String(r.project_id));
        if (r.property_id) propertyIds.add(String(r.property_id));
        purchasesAndBookings.push(mapPurchaseRowToDto(r));
      }

      try {
        const bRows = db
          .prepare(
            `SELECT h.id, h.project_id, h.property_id, h.new_status, h.new_price, h.occurred_at,
                    p.property_number, p.property_type, pr.name AS project_name, pr.location, pr.city
             FROM inventory_status_history h
             JOIN properties p ON p.id = h.property_id AND p.organization_id = h.organization_id
             JOIN projects pr ON pr.id = h.project_id AND pr.organization_id = h.organization_id
             WHERE h.organization_id = ? AND h.new_owner_customer_id = ?
             ORDER BY h.occurred_at DESC LIMIT 30`
          )
          .all(ctx.organizationId, ctx.customerId) as any[];
        for (const r of bRows) {
          if (r.project_id) projectIds.add(String(r.project_id));
          if (r.property_id) propertyIds.add(String(r.property_id));
          if (!purchasesAndBookings.some(p => p.itemLabel === r.property_number && p.projectOrGroupName === r.project_name)) {
            purchasesAndBookings.push({
              id: String(r.id),
              referenceLabel: `Unit ${r.property_number}`,
              projectOrGroupName: String(r.project_name || 'Project'),
              itemLabel: String(r.property_number),
              category: r.property_type ? String(r.property_type) : null,
              status: String(r.new_status || 'BOOKED'),
              purchaseDate: r.occurred_at ? String(r.occurred_at) : null,
              amount: r.new_price !== null && r.new_price !== undefined ? Number(r.new_price) : null,
            });
          }
        }
      } catch {
        // Table optional in minimal legacy DB
      }

      if (projectIds.size > 0) {
        const ids = Array.from(projectIds);
        const placeholders = ids.map(() => '?').join(',');
        const projRows = db
          .prepare(`SELECT id, name, project_type, location, city, status FROM projects WHERE organization_id = ? AND id IN (${placeholders})`)
          .all(ctx.organizationId, ...ids) as any[];
        for (const pr of projRows) {
          relevantItems.push({
            id: String(pr.id),
            title: String(pr.name),
            groupName: String(pr.name),
            location: pr.location ? String(pr.location) : null,
            city: pr.city ? String(pr.city) : null,
            category: pr.project_type ? String(pr.project_type) : null,
            status: String(pr.status || 'ACTIVE'),
            attributes: {},
          });
        }

        try {
          const layRows = db
            .prepare(
              `SELECT l.id, l.name, l.image_url, l.published_at, pr.name AS project_name
               FROM layouts l
               JOIN projects pr ON pr.id = l.project_id
               WHERE pr.organization_id = ? AND l.project_id IN (${placeholders}) AND l.status = 'PUBLISHED' AND pr.is_published = 1
               ORDER BY l.published_at DESC LIMIT 20`
            )
            .all(ctx.organizationId, ...ids) as any[];
          for (const l of layRows) {
            if (!l.image_url) continue;
            authorizedDocuments.push({
              id: String(l.id),
              title: String(l.name || 'Published Layout Plan'),
              documentType: 'PUBLISHED_LAYOUT',
              projectOrGroupName: l.project_name ? String(l.project_name) : null,
              url: String(l.image_url),
              publishedAt: l.published_at ? String(l.published_at) : null,
            });
          }
        } catch {
          // Layouts optional
        }
      }

      // Public communication history ONLY (strictly visibility = 'PUBLIC')
      try {
        const msgRows = db
          .prepare(
            `SELECT m.id, m.conversation_id, c.subject, m.sender_type, m.body_text, m.created_at
             FROM connect_messages m
             JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id
             WHERE m.organization_id = ? AND c.customer_id = ? AND m.visibility = 'PUBLIC'
             ORDER BY m.created_at DESC LIMIT 30`
          )
          .all(ctx.organizationId, ctx.customerId) as any[];
        for (const m of msgRows) {
          communicationHistory.push({
            id: String(m.id),
            conversationId: String(m.conversation_id),
            subject: String(m.subject || 'Support Conversation'),
            senderRole: String(m.sender_type).toUpperCase() === 'CUSTOMER' ? 'CUSTOMER' : 'TEAM',
            bodyText: String(m.body_text || ''),
            createdAt: String(m.created_at),
          });
        }
      } catch {
        // Connect tables optional
      }
    }

    // Merge customer-assigned projects (`customer_projects`) — enriching/replacing bare catalog cards when linked
    try {
      const assignedProjects = await customerProjectBookingService.listCustomerProjectsForCustomer(
        ctx.organizationId,
        ctx.customerId
      );
      const linkedCatalogIds = new Set<string>();
      const assignedDtos: RelationshipCatalogDetailDto[] = assignedProjects.map(ap => {
        if (ap.catalogProjectId) linkedCatalogIds.add(ap.catalogProjectId);
        return {
          id: ap.id,
          catalogProjectId: ap.catalogProjectId,
          title: ap.title,
          groupName: ap.title,
          description: ap.description,
          location: ap.location,
          city: ap.city,
          category: ap.category,
          status: ap.status,
          progressPercent: ap.progressPercent,
          startDate: ap.startDate,
          expectedCompletionDate: ap.expectedCompletionDate,
          milestones: ap.milestones,
          customerNotes: ap.customerNotes,
          media: ap.media,
          updatedAt: ap.updatedAt,
          attributes: {},
        };
      });
      const remainingCatalog = relevantItems.filter(item => !linkedCatalogIds.has(item.id));
      relevantItems.length = 0;
      relevantItems.push(...assignedDtos, ...remainingCatalog);
    } catch {
      // Customer projects table optional during pre-0046 compatibility
    }

    // Build safe customer-facing milestone updates from purchases/bookings
    for (const pb of purchasesAndBookings.slice(0, 10)) {
      updates.push({
        id: `upd_${pb.id}`,
        title: `${pb.projectOrGroupName} — ${pb.referenceLabel}`,
        summary: `Current status: ${pb.status}${pb.purchaseDate ? ` (recorded ${pb.purchaseDate})` : ''}.`,
        occurredAt: pb.purchaseDate || new Date().toISOString(),
        category: 'BOOKING_UPDATE',
      });
    }

    return {
      purchasesAndBookings,
      relevantItems,
      updates,
      authorizedDocuments,
      communicationHistory,
    };
  },
};
