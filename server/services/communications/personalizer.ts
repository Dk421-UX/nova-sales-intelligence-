export type CommunicationPurpose =
  | 'RELATIONSHIP_MAINTENANCE'
  | 'NEW_PROJECT_ANNOUNCEMENT'
  | 'PROJECT_UPDATE'
  | 'ENQUIRY_FOLLOWUP'
  | 'SERVICE_UPDATE'
  | 'EVENT_INVITATION'
  | 'FEEDBACK_REQUEST';

export interface CustomerPersonalizationContext {
  companyName: string;
  customerName: string;
  previousProjects: string[];
  purchaseCount: number;
  targetProjectName?: string | null;
  targetProjectLocation?: string | null;
  pendingFollowupTitle?: string | null;
  templateBody?: string | null;
  templateSubject?: string | null;
  purpose: CommunicationPurpose;
}

export interface GroundedPersonalizedMessage {
  subject: string;
  body: string;
  groundingFacts: Record<string, unknown>;
}

/**
 * Generates factually grounded, individualized customer messages.
 * NEVER invents discounts, prices, offers, guarantees, or unrecorded conversations.
 */
export function generateGroundedPersonalizedMessage(ctx: CustomerPersonalizationContext): GroundedPersonalizedMessage {
  const firstName = String(ctx.customerName || 'Valued Customer').trim().split(/\s+/)[0] || 'Valued Customer';
  const prevProject = ctx.previousProjects[0] || null;
  const targetProject = ctx.targetProjectName?.trim() || null;
  const targetLocation = ctx.targetProjectLocation?.trim() || null;

  const groundingFacts: Record<string, unknown> = {
    companyName: ctx.companyName,
    customerName: ctx.customerName,
    purchaseCount: ctx.purchaseCount,
    previousProjects: ctx.previousProjects,
    targetProjectName: targetProject,
    pendingFollowupTitle: ctx.pendingFollowupTitle || null,
    purpose: ctx.purpose,
  };

  // If a company template is provided, perform strict safe placeholder substitution with verified facts only
  if (ctx.templateBody && ctx.templateBody.trim()) {
    const replaceVars = (tpl: string) =>
      tpl
        .replace(/\{\{\s*customer_name\s*\}\}/gi, ctx.customerName)
        .replace(/\{\{\s*first_name\s*\}\}/gi, firstName)
        .replace(/\{\{\s*company_name\s*\}\}/gi, ctx.companyName)
        .replace(/\{\{\s*previous_project\s*\}\}/gi, prevProject || 'your previous project with us')
        .replace(/\{\{\s*target_project\s*\}\}/gi, targetProject || 'our latest community')
        .replace(/\{\{\s*target_location\s*\}\}/gi, targetLocation || '');

    return {
      subject: replaceVars(ctx.templateSubject || `Update from ${ctx.companyName}`),
      body: replaceVars(ctx.templateBody),
      groundingFacts,
    };
  }

  let subject = `Greetings from ${ctx.companyName}`;
  let body = '';

  switch (ctx.purpose) {
    case 'NEW_PROJECT_ANNOUNCEMENT': {
      subject = targetProject
        ? `Introducing ${targetProject} — ${ctx.companyName}`
        : `New Project Update from ${ctx.companyName}`;
      const relationLine = prevProject
        ? `Thank you for your continued association with ${ctx.companyName} through ${prevProject}. `
        : `Thank you for staying connected with ${ctx.companyName}. `;
      const projectLine = targetProject
        ? `We would like to share verified details about ${targetProject}${targetLocation ? ` in ${targetLocation}` : ''}. `
        : `We have a new project update available for your review. `;
      body = `Hello ${firstName}, ${relationLine}${projectLine}Please reply if you would like our team to share the brochure or schedule a site visit. Reply STOP to opt out.`;
      break;
    }

    case 'ENQUIRY_FOLLOWUP': {
      subject = `Following up on your enquiry — ${ctx.companyName}`;
      const topic = ctx.pendingFollowupTitle || targetProject || prevProject || 'your recent enquiry';
      body = `Hello ${firstName}, we are following up from ${ctx.companyName} regarding ${topic}. Please let us know if you need any additional verified details or would like to speak with our team. Reply STOP to opt out.`;
      break;
    }

    case 'PROJECT_UPDATE': {
      const proj = targetProject || prevProject || 'your project';
      subject = `Project Update: ${proj} — ${ctx.companyName}`;
      body = `Hello ${firstName}, here is an official update from ${ctx.companyName} regarding ${proj}. Please reply if you would like our customer support team to assist you with current status details. Reply STOP to opt out.`;
      break;
    }

    case 'SERVICE_UPDATE': {
      subject = `Customer Service Update — ${ctx.companyName}`;
      body = `Hello ${firstName}, our customer care team at ${ctx.companyName} is checking in to ensure all documentation and support needs${prevProject ? ` for ${prevProject}` : ''} are taken care of smoothly. Reply STOP to opt out.`;
      break;
    }

    case 'EVENT_INVITATION': {
      subject = `Invitation from ${ctx.companyName}`;
      body = `Hello ${firstName}, as a valued contact of ${ctx.companyName}${prevProject ? ` (${prevProject})` : ''}, you are warmly invited to connect with our team${targetProject ? ` for our upcoming ${targetProject} preview` : ''}. Please reply if you would like event timing and location details. Reply STOP to opt out.`;
      break;
    }

    case 'FEEDBACK_REQUEST': {
      subject = `We value your feedback — ${ctx.companyName}`;
      body = `Hello ${firstName}, thank you for your association with ${ctx.companyName}${prevProject ? ` on ${prevProject}` : ''}. We would appreciate hearing your feedback on your experience with our team so we can serve you better. Reply STOP to opt out.`;
      break;
    }

    case 'RELATIONSHIP_MAINTENANCE':
    default: {
      subject = `Checking in from ${ctx.companyName}`;
      const historyNote =
        ctx.purchaseCount > 1
          ? `Thank you for trusting ${ctx.companyName} across ${ctx.purchaseCount} recorded purchases.`
          : prevProject
            ? `Thank you for being part of the ${prevProject} community with ${ctx.companyName}.`
            : `Thank you for being connected with ${ctx.companyName}.`;
      body = `Hello ${firstName}, ${historyNote} Please feel free to reach out anytime if our team can assist you or your family with verified project information. Reply STOP to opt out.`;
      break;
    }
  }

  return { subject, body, groundingFacts };
}
