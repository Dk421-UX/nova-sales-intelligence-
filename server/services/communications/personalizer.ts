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
  propertyName?: string | null;
  plotNumber?: string | null;
  plotSize?: string | number | null;
  purchaseDate?: string | null;
  investmentInterest?: string | null;
  customerStatus?: string | null;
  location?: string | null;
  pendingFollowupTitle?: string | null;
  templateBody?: string | null;
  templateSubject?: string | null;
  purpose: CommunicationPurpose;
}

export const SUPPORTED_PERSONALIZATION_TOKENS = [
  { token: '{{customer_name}}', label: 'Customer Name', fallback: 'Valued Customer' },
  { token: '{{company_name}}', label: 'Company Name', fallback: 'our team' },
  { token: '{{property_name}}', label: 'Property / Project Name', fallback: 'our featured property' },
  { token: '{{plot_number}}', label: 'Plot / Unit Number', fallback: 'your selected plot' },
  { token: '{{plot_size}}', label: 'Plot Size (sq.ft)', fallback: 'standard layout size' },
  { token: '{{purchase_date}}', label: 'Purchase Date', fallback: 'your recent booking' },
  { token: '{{investment_interest}}', label: 'Investment Interest', fallback: 'real estate investment opportunities' },
  { token: '{{customer_status}}', label: 'Customer Status', fallback: 'Active' },
  { token: '{{location}}', label: 'Location / City', fallback: 'your preferred location' },
] as const;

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

  const propertyName = (ctx.propertyName || targetProject || prevProject || '').trim() || 'our featured property';
  const plotNumber = (ctx.plotNumber || '').trim() || 'your selected plot';
  const plotSize =
    ctx.plotSize !== undefined && ctx.plotSize !== null && String(ctx.plotSize).trim() !== ''
      ? `${String(ctx.plotSize).trim().replace(/\s*sq\.?ft\.?$/i, '')} sq.ft`
      : 'standard layout size';
  const purchaseDate = (ctx.purchaseDate || '').trim() || 'your recent booking';
  const investmentInterest = (ctx.investmentInterest || '').trim() || 'real estate investment opportunities';
  const customerStatus = (ctx.customerStatus || '').trim() || 'Active';
  const location = (ctx.location || targetLocation || '').trim() || 'your preferred location';

  // If a company template is provided, perform strict safe placeholder substitution with verified facts + safe fallbacks
  if (ctx.templateBody && ctx.templateBody.trim()) {
    const replaceVars = (tpl: string) =>
      tpl
        .replace(/\{\{\s*customer_name\s*\}\}/gi, ctx.customerName || 'Valued Customer')
        .replace(/\{\{\s*first_name\s*\}\}/gi, firstName)
        .replace(/\{\{\s*company_name\s*\}\}/gi, ctx.companyName || 'our team')
        .replace(/\{\{\s*previous_project\s*\}\}/gi, prevProject || 'your previous project with us')
        .replace(/\{\{\s*target_project\s*\}\}/gi, targetProject || 'our latest community')
        .replace(/\{\{\s*target_location\s*\}\}/gi, targetLocation || location)
        .replace(/\{\{\s*property_name\s*\}\}/gi, propertyName)
        .replace(/\{\{\s*plot_number\s*\}\}/gi, plotNumber)
        .replace(/\{\{\s*plot_size\s*\}\}/gi, plotSize)
        .replace(/\{\{\s*purchase_date\s*\}\}/gi, purchaseDate)
        .replace(/\{\{\s*investment_interest\s*\}\}/gi, investmentInterest)
        .replace(/\{\{\s*customer_status\s*\}\}/gi, customerStatus)
        .replace(/\{\{\s*location\s*\}\}/gi, location);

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
