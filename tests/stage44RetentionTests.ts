import express from 'express';
import { Server } from 'http';
import { saasRouter } from '../server/routes/saasApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { retentionRouter } from '../server/routes/retentionApi.ts';

export async function runStage44RetentionTests(assertFn: (cond: boolean, msg: string) => void) {
  console.log('\n[TEST GROUP 21] Stage 4.4 Customer Relationship, Lifecycle, Segmentation & Retention Intelligence');

  const app = express();
  app.use(express.json());
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/retention', retentionRouter);

  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}`;
    const suffix = Date.now().toString(36);

    // Onboard Real-Estate Org A and Universal Org B
    const onbA = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Retention Estates ${suffix}`,
        businessCategory: 'real_estate',
        account: { displayName: 'Ret Owner A', email: `ret.a.${suffix}@estates.test`, password: 'StrongPassword123!' },
      }),
    });
    assertFn(onbA.status === 201, 'Stage 4.4 Org A onboarding succeeds');
    const dataA = await onbA.json() as any;
    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;

    const onbB = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Retail Co ${suffix}`,
        businessCategory: 'retail',
        account: { displayName: 'Ret Owner B', email: `ret.b.${suffix}@retail.test`, password: 'StrongPassword123!' },
      }),
    });
    assertFn(onbB.status === 201, 'Stage 4.4 Org B onboarding succeeds');
    const dataB = await onbB.json() as any;
    const tokenB = dataB.token as string;
    const userBId = dataB.user.id as string;

    // 1. Configurable industry lifecycle config (real_estate vs universal)
    const cfgA = ((await (await fetch(`${base}/api/crm/retention/config`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json()) as any).config;
    assertFn(cfgA.industryAdapter === 'real_estate' && cfgA.stages.some((s: any) => s.key === 'SITE_VISIT'), 'Real-estate company defaults to Real Estate lifecycle adapter');

    const cfgUpdate = await fetch(`${base}/api/crm/retention/config`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inactivityDays: 45 }),
    });
    assertFn(cfgUpdate.status === 200, 'Company can configure custom inactivity window');

    // 2. Create repeat buyer customer (2 purchases across 2 projects, missing email -> triggers REPEAT_BUYER + MULTI_PROJECT + INCOMPLETE_CONTACT)
    const c1 = ((await (await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Vikramaditya Rao',
        city: 'Chennai',
        contacts: [{ contactType: 'PHONE', value: '9840999111', isPrimary: true }],
      }),
    })).json()) as any).customer;

    await fetch(`${base}/api/crm/customers/purchases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: c1.id, projectNameRaw: 'Nova Diya Gardens', propertyNumberRaw: '12', amount: 3000000, purchaseDate: '2026-01-15' }),
    });
    await fetch(`${base}/api/crm/customers/purchases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: c1.id, projectNameRaw: 'Nova Pinnacle', propertyNumberRaw: '24', amount: 4200000, purchaseDate: '2026-05-10' }),
    });

    // 3. Refresh retention intelligence & verify lifecycle + recommendations + deduplicated activities
    const ref1 = await fetch(`${base}/api/crm/retention/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assertFn(ref1.status === 200, 'Retention intelligence refresh executes cleanly');
    const refData1 = await ref1.json() as any;
    assertFn(refData1.summary.customersEvaluated === 1 && refData1.summary.recommendationsGenerated >= 3, 'Refresh evaluates customers and generates evidence-backed recommendations');

    // Idempotent second refresh must not duplicate purchase activities
    const ref2 = await fetch(`${base}/api/crm/retention/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    const refData2 = await ref2.json() as any;
    assertFn(refData2.summary.activitiesSynced === 0, 'Repeated refresh does not duplicate customer activities');

    // Manual lifecycle transition (POST_PURCHASE)
    const manLifeRes = await fetch(`${base}/api/crm/retention/customers/${c1.id}/lifecycle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ toStage: 'POST_PURCHASE', reason: 'Completed handover call with customer' }),
    });
    assertFn(manLifeRes.status === 201, 'Manual lifecycle transition records auditable event');

    // 4. Customer Segmentation (Preview, Save, Members, Edit, Delete)
    const prevRes = await fetch(`${base}/api/crm/retention/segments/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        logicOperator: 'AND',
        conditions: [
          { field: 'min_purchases', operator: 'gte', value: 2 },
          { field: 'city', operator: 'eq', value: 'Chennai' },
        ],
      }),
    });
    const prevData = await prevRes.json() as any;
    assertFn(prevRes.status === 200 && prevData.preview.memberCount === 1, 'AND/OR customer segment preview matches repeat Chennai buyer');

    const saveSegRes = await fetch(`${base}/api/crm/retention/segments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Chennai Repeat Buyers',
        logicOperator: 'AND',
        conditions: [{ field: 'min_purchases', operator: 'gte', value: 2 }],
      }),
    });
    assertFn(saveSegRes.status === 201, 'Saved customer segment persists cleanly');
    const segId = ((await saveSegRes.json()) as any).segment.id as string;

    const segMembersRes = await fetch(`${base}/api/crm/retention/segments/${segId}/members`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assertFn(segMembersRes.status === 200 && ((await segMembersRes.json()) as any).memberCount === 1, 'Saved segment dynamic evaluation returns matching customer');

    // 5. Follow-up Management (idempotency, assignee authorization, completion -> auto activity)
    const badAssigneeRes = await fetch(`${base}/api/crm/retention/followups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId: c1.id,
        assignedToUserId: userBId, // belongs to Org B, NOT Org A!
        title: 'Unauthorized Cross-Org Assignment',
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    assertFn(badAssigneeRes.status === 403, 'Assigning a follow-up to an employee outside the company is rejected with 403');

    const fupKey = `fup-idemp-${suffix}`;
    const fupRes = await fetch(`${base}/api/crm/retention/followups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId: c1.id,
        title: 'Post-purchase check-in call',
        category: 'Post-Purchase Check-in',
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
        idempotencyKey: fupKey,
      }),
    });
    assertFn(fupRes.status === 201, 'Follow-up creation succeeds');
    const fupId = ((await fupRes.json()) as any).followup.id as string;

    const fupReplay = await fetch(`${base}/api/crm/retention/followups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId: c1.id,
        title: 'Post-purchase check-in call',
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
        idempotencyKey: fupKey,
      }),
    });
    assertFn(fupReplay.status === 200 && ((await fupReplay.json()) as any).idempotentReplay === true, 'Duplicate follow-up creation is safely idempotent');

    const fupComplete = await fetch(`${base}/api/crm/retention/followups/${fupId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'COMPLETED', notes: 'Customer satisfied and interested in future phases' }),
    });
    assertFn(fupComplete.status === 200, 'Follow-up completion persists and logs activity');

    // 6. Customer 360 & Retention Dashboard Integration
    const c360 = await (await fetch(`${base}/api/crm/customers/${c1.id}`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json() as any;
    assertFn(
      Array.isArray(c360.lifecycleEvents) && c360.lifecycleEvents.length >= 2 &&
        Array.isArray(c360.activities) && c360.activities.length >= 3 &&
        Array.isArray(c360.followups) && c360.followups.length === 1 &&
        Array.isArray(c360.recommendations) && c360.recommendations.length >= 3,
      'Customer 360 integrates lifecycle events, activities, follow-ups, and retention recommendations'
    );

    const dash = ((await (await fetch(`${base}/api/crm/retention/dashboard`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json()) as any).dashboard;
    assertFn(dash.metrics.totalCustomers === 1 && dash.metrics.repeatCustomers === 1 && dash.metrics.completedFollowups === 1, 'Retention dashboard computes accurate database-backed metrics');

    // 7. Cross-Company Security Isolation
    const crossDash = await fetch(`${base}/api/crm/retention/dashboard`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assertFn(crossDash.status === 403, 'Cross-company access to retention dashboard is rejected with 403');

    const crossSeg = await fetch(`${base}/api/crm/retention/segments/${segId}/members`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assertFn(crossSeg.status === 403, 'Cross-company access to saved customer segment is rejected with 403');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
