import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { getAuth } from '../../middleware/requireAuth.js';
import { updateSettingsBodySchema } from './settings.schemas.js';
import { getSettings, updateSettings } from './settings.service.js';

// 200 { settings }
export async function getSettingsHandler(_req: Request, res: Response): Promise<void> {
  res.status(200).json({ settings: await getSettings() });
}

// 200 { settings }. A bad body is a 400 with details (errorHandler).
export async function updateSettingsHandler(req: Request, res: Response): Promise<void> {
  const body = updateSettingsBodySchema.parse(req.body);
  res.status(200).json({ settings: await updateSettings(body, getAuth(req), clientIp(req)) });
}
