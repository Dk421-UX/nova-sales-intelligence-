import { CustomerRetentionSnapshot, daysSince } from '../retention/lifecycleAndRetentionEngine.ts';

export interface IntelligenceLabels {
  industryType: string;
  projectLabel: string;
  inventoryLabel: string;
  unitLabel: string;
}

export function getDefaultIntelligenceLabels(businessCategory?: string | null): IntelligenceLabels {
  const cat = (businessCategory || 'real_estate').toLowerCase();
  if (cat === 'real_estate') {
    return { industryType: 'real_estate', projectLabel: 'Project', inventoryLabel: 'Property', unitLabel: 'Plot / Unit' };
  }
  if (cat === 'retail') {
    return { industryType: 'retail', projectLabel: 'Catalog', inventoryLabel: 'Product', unitLabel: 'Item' };
  }
  if (cat === 'healthcare') {
    return { industryType: 'healthcare', projectLabel: 'Department', inventoryLabel: 'Service', unitLabel: 'Slot' };
  }
  return { industryType: cat, projectLabel: 'Portfolio', inventoryLabel: 'Inventory Item', unitLabel: 'Unit' };
}

export interface RawProjectNode {
  id: string;
  slug: string;
  name: string;
  projectType: string;
  location: string;
  city: string;
  status: string;
  updatedAt: string;
}

export interface RawPropertyNode {
  id: string;
  projectId: string;
  propertyNumber: string;
  propertyType: string;
  status: string;
  areaSqft: number | null;
  facing: string | null;
  price: number | null;
  isArchived: boolean;
  updatedAt: string;
}

export interface InventoryItemAssessment {
  property: RawPropertyNode;
  projectName: string;
  projectCity: string;
  completenessState: 'VERIFIED' | 'INCOMPLETE' | 'OUTDATED' | 'CONFLICT';
  missingFields: string[];
  linkedPurchaseIds: string[];
  linkedCustomerIds: string[];
}

export interface ProjectIntelligenceSummary {
  projectId: string;
  name: string;
  slug: string;
  projectType: string;
  location: string;
  city: string;
  status: string;
  totalInventory: number;
  availableCount: number;
  bookedCount: number;
  soldOrRegisteredCount: number;
  reservedOrBlockedCount: number;
  incompleteCount: number;
  completenessPercent: number;
  verifiedPurchasesCount: number;
  recordedRevenue: number;
  enquiriesCount: number;
  unresolvedEnquiriesCount: number;
  distinctCustomersCount: number;
}

export interface ComputedBusinessOpportunity {
  opportunityKey: string;
  opportunityType:
    | 'EXISTING_CUSTOMER_PROJECT_INTEREST'
    | 'PREVIOUS_BUYER_NEW_PROJECT'
    | 'REPEAT_BUYER_RELATIONSHIP'
    | 'UNRESOLVED_ENQUIRY'
    | 'FOLLOWUP_DUE_ATTENTION'
    | 'AVAILABLE_INVENTORY_MATCH'
    | 'PROJECT_INVENTORY_DATA_GAP'
    | 'INVENTORY_PURCHASE_CONFLICT'
    | 'INACTIVE_CUSTOMER_REVIEW';
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  title: string;
  explanation: string;
  customerId: string | null;
  projectId: string | null;
  propertyId: string | null;
  supportingEvidence: Record<string, unknown>;
  sourceRecords: Array<{ type: string; id: string; label?: string }>;
  evidenceStrength: 'VERIFIED_FACT' | 'STRONG_EVIDENCE' | 'MODERATE_EVIDENCE';
  recommendedAction: string;
}

export function assessInventoryAndProjects(input: {
  projects: RawProjectNode[];
  properties: RawPropertyNode[];
  customers: CustomerRetentionSnapshot[];
  staleDaysThreshold?: number;
  nowMs?: number;
}): {
  overview: {
    totalProjects: number;
    totalInventory: number;
    availableInventory: number;
    bookedInventory: number;
    soldOrRegisteredInventory: number;
    reservedOrBlockedInventory: number;
    incompleteRecords: number;
    conflictRecords: number;
    completenessPercent: number;
  };
  projectSummaries: ProjectIntelligenceSummary[];
  inventoryAssessments: InventoryItemAssessment[];
} {
  const nowMs = input.nowMs ?? Date.now();
  const staleDays = input.staleDaysThreshold ?? 180;

  const projectById = new Map<string, RawProjectNode>();
  for (const p of input.projects) projectById.set(p.id, p);

  // Map purchases & enquiries by propertyId and projectId
  const purchasesByPropId = new Map<string, Array<{ purchaseId: string; customerId: string; amount: number | null; status: string }>>();
  const purchasesByProjectId = new Map<string, Array<{ purchaseId: string; customerId: string; amount: number | null; status: string }>>();
  const enquiriesByProjectId = new Map<string, Array<{ enquiryId: string; customerId: string; status: string }>>();

  for (const c of input.customers) {
    for (const p of c.purchases) {
      if (p.transactionStatus === 'CANCELLED') continue;
      if (p.propertyId) {
        const arr = purchasesByPropId.get(p.propertyId) || [];
        arr.push({ purchaseId: p.id, customerId: c.id, amount: p.amount, status: p.transactionStatus });
        purchasesByPropId.set(p.propertyId, arr);
      }
      if (p.projectId) {
        const arr = purchasesByProjectId.get(p.projectId) || [];
        arr.push({ purchaseId: p.id, customerId: c.id, amount: p.amount, status: p.transactionStatus });
        purchasesByProjectId.set(p.projectId, arr);
      }
    }
    for (const e of c.enquiries) {
      if (e.projectId) {
        const arr = enquiriesByProjectId.get(e.projectId) || [];
        arr.push({ enquiryId: e.id, customerId: c.id, status: e.status });
        enquiriesByProjectId.set(e.projectId, arr);
      }
    }
  }

  const activeProps = input.properties.filter(pr => !pr.isArchived);
  const inventoryAssessments: InventoryItemAssessment[] = [];

  let availableInventory = 0;
  let bookedInventory = 0;
  let soldOrRegisteredInventory = 0;
  let reservedOrBlockedInventory = 0;
  let incompleteRecords = 0;
  let conflictRecords = 0;

  const projCounters = new Map<string, {
    total: number;
    available: number;
    booked: number;
    sold: number;
    reserved: number;
    incomplete: number;
  }>();

  for (const pr of activeProps) {
    const proj = projectById.get(pr.projectId);
    const counters = projCounters.get(pr.projectId) || { total: 0, available: 0, booked: 0, sold: 0, reserved: 0, incomplete: 0 };
    counters.total++;

    const st = (pr.status || '').toUpperCase();
    if (st === 'AVAILABLE') { availableInventory++; counters.available++; }
    else if (st === 'BOOKED') { bookedInventory++; counters.booked++; }
    else if (st === 'SOLD' || st === 'REGISTERED') { soldOrRegisteredInventory++; counters.sold++; }
    else { reservedOrBlockedInventory++; counters.reserved++; }

    const missingFields: string[] = [];
    if (pr.areaSqft === null || pr.areaSqft === undefined || pr.areaSqft <= 0) missingFields.push('area_sqft');
    if (pr.price === null || pr.price === undefined || pr.price <= 0) missingFields.push('price');
    if (!pr.facing || !pr.facing.trim()) missingFields.push('facing');

    const linkedPurchases = purchasesByPropId.get(pr.id) || [];
    const hasStatusPurchaseConflict = st === 'AVAILABLE' && linkedPurchases.length > 0;
    const ageDays = daysSince(pr.updatedAt, nowMs);

    let completenessState: InventoryItemAssessment['completenessState'] = 'VERIFIED';
    if (hasStatusPurchaseConflict) {
      completenessState = 'CONFLICT';
      conflictRecords++;
      counters.incomplete++;
    } else if (missingFields.length > 0) {
      completenessState = 'INCOMPLETE';
      incompleteRecords++;
      counters.incomplete++;
    } else if (ageDays !== null && ageDays > staleDays) {
      completenessState = 'OUTDATED';
    }

    projCounters.set(pr.projectId, counters);
    inventoryAssessments.push({
      property: pr,
      projectName: proj?.name || pr.projectId,
      projectCity: proj?.city || '',
      completenessState,
      missingFields,
      linkedPurchaseIds: linkedPurchases.map(lp => lp.purchaseId),
      linkedCustomerIds: Array.from(new Set(linkedPurchases.map(lp => lp.customerId))),
    });
  }

  const projectSummaries: ProjectIntelligenceSummary[] = input.projects.map(proj => {
    const c = projCounters.get(proj.id) || { total: 0, available: 0, booked: 0, sold: 0, reserved: 0, incomplete: 0 };
    const pList = purchasesByProjectId.get(proj.id) || [];
    const eList = enquiriesByProjectId.get(proj.id) || [];
    const distinctCusts = new Set<string>([
      ...pList.map(x => x.customerId),
      ...eList.map(x => x.customerId),
    ]);
    const recordedRevenue = pList.reduce((sum, x) => sum + (x.amount && x.amount > 0 ? x.amount : 0), 0);
    const completenessPercent = c.total > 0 ? Math.round(((c.total - c.incomplete) / c.total) * 100) : 100;

    return {
      projectId: proj.id,
      name: proj.name,
      slug: proj.slug,
      projectType: proj.projectType,
      location: proj.location,
      city: proj.city,
      status: proj.status,
      totalInventory: c.total,
      availableCount: c.available,
      bookedCount: c.booked,
      soldOrRegisteredCount: c.sold,
      reservedOrBlockedCount: c.reserved,
      incompleteCount: c.incomplete,
      completenessPercent,
      verifiedPurchasesCount: pList.length,
      recordedRevenue,
      enquiriesCount: eList.length,
      unresolvedEnquiriesCount: eList.filter(e => e.status === 'NEW' || e.status === 'OPEN').length,
      distinctCustomersCount: distinctCusts.size,
    };
  });

  const totalInventory = activeProps.length;
  const completenessPercent =
    totalInventory > 0 ? Math.round(((totalInventory - incompleteRecords - conflictRecords) / totalInventory) * 100) : 100;

  return {
    overview: {
      totalProjects: input.projects.length,
      totalInventory,
      availableInventory,
      bookedInventory,
      soldOrRegisteredInventory,
      reservedOrBlockedInventory,
      incompleteRecords,
      conflictRecords,
      completenessPercent,
    },
    projectSummaries,
    inventoryAssessments,
  };
}

/**
 * Deterministic, explainable Business Opportunity Discovery Engine.
 * Never fabricates purchase intent; every opportunity cites verified source records.
 */
export function discoverBusinessOpportunities(input: {
  projects: RawProjectNode[];
  projectSummaries: ProjectIntelligenceSummary[];
  inventoryAssessments: InventoryItemAssessment[];
  customers: CustomerRetentionSnapshot[];
  overdueFollowups: Array<{ id: string; customerId: string; customerName: string; title: string; dueAt: string }>;
  inactivityDays?: number;
  nowMs?: number;
}): ComputedBusinessOpportunity[] {
  const nowMs = input.nowMs ?? Date.now();
  const inactivityDays = input.inactivityDays ?? 60;
  const opps: ComputedBusinessOpportunity[] = [];

  const summaryByProjectId = new Map<string, ProjectIntelligenceSummary>();
  for (const s of input.projectSummaries) summaryByProjectId.set(s.projectId, s);

  const projectsWithAvailability = input.projectSummaries.filter(s => s.availableCount > 0 && s.status === 'ACTIVE');

  // 1. Inventory-Purchase conflicts (HIGH priority data integrity opportunity)
  for (const inv of input.inventoryAssessments) {
    if (inv.completenessState === 'CONFLICT') {
      opps.push({
        opportunityKey: `inv_conflict:${inv.property.id}`,
        opportunityType: 'INVENTORY_PURCHASE_CONFLICT',
        priority: 'HIGH',
        title: `Verify status conflict for ${inv.projectName} — Unit ${inv.property.propertyNumber}`,
        explanation: `Unit ${inv.property.propertyNumber} in ${inv.projectName} is currently marked AVAILABLE, yet ${inv.linkedPurchaseIds.length} active purchase record(s) reference this unit.`,
        customerId: inv.linkedCustomerIds[0] || null,
        projectId: inv.property.projectId,
        propertyId: inv.property.id,
        supportingEvidence: {
          currentStatus: inv.property.status,
          linkedPurchaseIds: inv.linkedPurchaseIds,
          linkedCustomerIds: inv.linkedCustomerIds,
        },
        sourceRecords: [
          { type: 'PROPERTY', id: inv.property.id, label: `Unit ${inv.property.propertyNumber}` },
          ...inv.linkedPurchaseIds.map(pid => ({ type: 'PURCHASE', id: pid })),
        ],
        evidenceStrength: 'VERIFIED_FACT',
        recommendedAction: 'Review the purchase record and update the unit availability status if the unit is booked or sold.',
      });
    }
  }

  // 2. Project inventory data gaps
  for (const ps of input.projectSummaries) {
    if (ps.incompleteCount > 0) {
      opps.push({
        opportunityKey: `proj_gap:${ps.projectId}`,
        opportunityType: 'PROJECT_INVENTORY_DATA_GAP',
        priority: ps.completenessPercent < 70 ? 'HIGH' : 'MEDIUM',
        title: `Complete missing inventory details for ${ps.name}`,
        explanation: `${ps.incompleteCount} of ${ps.totalInventory} unit(s) in ${ps.name} are missing verified area, facing, or pricing information (${ps.completenessPercent}% complete).`,
        customerId: null,
        projectId: ps.projectId,
        propertyId: null,
        supportingEvidence: {
          incompleteCount: ps.incompleteCount,
          totalInventory: ps.totalInventory,
          completenessPercent: ps.completenessPercent,
        },
        sourceRecords: [{ type: 'PROJECT', id: ps.projectId, label: ps.name }],
        evidenceStrength: 'VERIFIED_FACT',
        recommendedAction: 'Review incomplete units in Inventory Explorer and update verified pricing, area, and specifications.',
      });
    }
  }

  // 3. Overdue employee follow-ups
  for (const f of input.overdueFollowups) {
    opps.push({
      opportunityKey: `overdue_fup:${f.id}`,
      opportunityType: 'FOLLOWUP_DUE_ATTENTION',
      priority: 'HIGH',
      title: `Overdue follow-up for ${f.customerName}: ${f.title}`,
      explanation: `Scheduled follow-up "${f.title}" was due on ${new Date(f.dueAt).toLocaleDateString()} and remains pending.`,
      customerId: f.customerId,
      projectId: null,
      propertyId: null,
      supportingEvidence: { followupId: f.id, dueAt: f.dueAt },
      sourceRecords: [
        { type: 'FOLLOWUP', id: f.id, label: f.title },
        { type: 'CUSTOMER', id: f.customerId, label: f.customerName },
      ],
      evidenceStrength: 'VERIFIED_FACT',
      recommendedAction: 'Complete or reschedule this follow-up in Customer Insights.',
    });
  }

  // 4. Customer-centric opportunities (enquiries, repeat buyers, available inventory match, previous buyers, inactive review)
  for (const cust of input.customers) {
    const validPurchases = cust.purchases.filter(p => p.transactionStatus !== 'CANCELLED');
    const openEnquiries = cust.enquiries.filter(e => e.status === 'NEW' || e.status === 'OPEN');

    // 4a. Unresolved enquiry + matching available project inventory
    for (const enq of openEnquiries) {
      const projSum = enq.projectId ? summaryByProjectId.get(enq.projectId) : undefined;
      if (projSum && projSum.availableCount > 0) {
        opps.push({
          opportunityKey: `enq_match:${cust.id}:${projSum.projectId}`,
          opportunityType: 'AVAILABLE_INVENTORY_MATCH',
          priority: 'HIGH',
          title: `${cust.customerName} enquired about ${projSum.name} (${projSum.availableCount} available)`,
          explanation: `${cust.customerName} has an open enquiry for ${projSum.name}, which currently has ${projSum.availableCount} available unit(s).`,
          customerId: cust.id,
          projectId: projSum.projectId,
          propertyId: null,
          supportingEvidence: {
            enquiryId: enq.id,
            enquiryDate: enq.createdAt,
            availableUnits: projSum.availableCount,
          },
          sourceRecords: [
            { type: 'CUSTOMER', id: cust.id, label: cust.customerName },
            { type: 'ENQUIRY', id: enq.id },
            { type: 'PROJECT', id: projSum.projectId, label: projSum.name },
          ],
          evidenceStrength: 'VERIFIED_FACT',
          recommendedAction: 'Review the customer profile and schedule a follow-up sharing current availability.',
        });
      } else {
        opps.push({
          opportunityKey: `open_enq:${enq.id}`,
          opportunityType: 'UNRESOLVED_ENQUIRY',
          priority: 'HIGH',
          title: `Unresolved enquiry from ${cust.customerName}`,
          explanation: `${cust.customerName} submitted an enquiry on ${new Date(enq.createdAt).toLocaleDateString()} that is still open.`,
          customerId: cust.id,
          projectId: enq.projectId || null,
          propertyId: null,
          supportingEvidence: { enquiryId: enq.id, status: enq.status, createdAt: enq.createdAt },
          sourceRecords: [
            { type: 'CUSTOMER', id: cust.id, label: cust.customerName },
            { type: 'ENQUIRY', id: enq.id },
          ],
          evidenceStrength: 'VERIFIED_FACT',
          recommendedAction: 'Assign a team member to respond to the customer enquiry.',
        });
      }
    }

    // 4b. Repeat buyer relationship (2+ verified purchases)
    if (validPurchases.length >= 2) {
      opps.push({
        opportunityKey: `repeat_buyer:${cust.id}`,
        opportunityType: 'REPEAT_BUYER_RELATIONSHIP',
        priority: 'MEDIUM',
        title: `Repeat customer relationship review: ${cust.customerName}`,
        explanation: `${cust.customerName} has ${validPurchases.length} verified purchase record(s) with your company.`,
        customerId: cust.id,
        projectId: validPurchases[0].projectId || null,
        propertyId: validPurchases[0].propertyId || null,
        supportingEvidence: {
          purchaseCount: validPurchases.length,
          purchaseIds: validPurchases.map(p => p.id),
        },
        sourceRecords: [
          { type: 'CUSTOMER', id: cust.id, label: cust.customerName },
          ...validPurchases.slice(0, 3).map(p => ({ type: 'PURCHASE', id: p.id })),
        ],
        evidenceStrength: 'VERIFIED_FACT',
        recommendedAction: 'Review customer history and consider scheduling a relationship check-in.',
      });
    }

    // 4c. Previous purchaser with other active projects available (strictly reviewable, never claiming intent)
    if (validPurchases.length >= 1 && projectsWithAvailability.length > 0) {
      const boughtProjectIds = new Set(validPurchases.map(p => p.projectId).filter(Boolean));
      const otherAvailable = projectsWithAvailability.find(p => !boughtProjectIds.has(p.projectId));
      if (otherAvailable) {
        opps.push({
          opportunityKey: `prev_buyer_proj:${cust.id}:${otherAvailable.projectId}`,
          opportunityType: 'PREVIOUS_BUYER_NEW_PROJECT',
          priority: 'LOW',
          title: `Review outreach to past buyer ${cust.customerName} regarding ${otherAvailable.name}`,
          explanation: `${cust.customerName} has ${validPurchases.length} verified past purchase(s), and ${otherAvailable.name} currently has ${otherAvailable.availableCount} available unit(s). Human review is recommended before any outreach.`,
          customerId: cust.id,
          projectId: otherAvailable.projectId,
          propertyId: null,
          supportingEvidence: {
            pastPurchaseCount: validPurchases.length,
            candidateProjectId: otherAvailable.projectId,
            availableUnits: otherAvailable.availableCount,
          },
          sourceRecords: [
            { type: 'CUSTOMER', id: cust.id, label: cust.customerName },
            { type: 'PROJECT', id: otherAvailable.projectId, label: otherAvailable.name },
          ],
          evidenceStrength: 'MODERATE_EVIDENCE',
          recommendedAction: 'Review customer preferences and communication consent before deciding whether to share project updates.',
        });
      }
    }

    // 4d. Inactive relationship review
    const inactiveDays = daysSince(cust.lastInteractionAt || cust.createdAt, nowMs);
    if (inactiveDays !== null && inactiveDays >= inactivityDays && cust.openFollowupsCount === 0) {
      opps.push({
        opportunityKey: `inactive_review:${cust.id}`,
        opportunityType: 'INACTIVE_CUSTOMER_REVIEW',
        priority: validPurchases.length > 0 ? 'MEDIUM' : 'LOW',
        title: `Review inactive relationship: ${cust.customerName} (${inactiveDays} days)`,
        explanation: `No recorded interaction for ${cust.customerName} in ${inactiveDays} days (threshold: ${inactivityDays} days).`,
        customerId: cust.id,
        projectId: null,
        propertyId: null,
        supportingEvidence: { inactiveDays, thresholdDays: inactivityDays, purchaseCount: validPurchases.length },
        sourceRecords: [{ type: 'CUSTOMER', id: cust.id, label: cust.customerName }],
        evidenceStrength: validPurchases.length > 0 ? 'STRONG_EVIDENCE' : 'MODERATE_EVIDENCE',
        recommendedAction: 'Review past history and schedule a check-in if appropriate.',
      });
    }
  }

  const prioWeight = { HIGH: 1, MEDIUM: 2, LOW: 3 };
  opps.sort((a, b) => prioWeight[a.priority] - prioWeight[b.priority]);
  return opps;
}
