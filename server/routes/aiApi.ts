import { Router, Request, Response } from 'express';
import { aiService } from '../services/ai/aiService.ts';
import { z } from 'zod';
import { rateLimit, validateBody } from '../middleware/security.ts';

export const aiRouter = Router();

const askSchema = z.object({ messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant', 'tool']), content: z.string().trim().min(1).max(4000) }).strict()).min(1).max(20), projectSlug: z.string().trim().max(160).optional() }).strict();
aiRouter.post('/ask', rateLimit('ai', Number(process.env.AI_RATE_LIMIT || 30), 60_000), validateBody(askSchema), async (req: Request, res: Response) => {
  try {
    const { messages, projectSlug } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Messages array is required.' });
    }

    const response = await aiService.askNova(messages, projectSlug);
    res.json({
      success: true,
      answer: response.text,
      executedTools: response.executedTools,
      verifiedData: response.verifiedData
    });
  } catch (err: any) {
    console.error('[AI Route Error]:', err);
    res.status(500).json({
      error: 'Ask Nova is currently unable to process your request. Please try again or explore properties directly on the interactive map.'
    });
  }
});
