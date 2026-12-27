import type { Request, Response } from 'express';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import {
  createAnnouncementBodySchema,
  listAnnouncementsQuerySchema,
  updateAnnouncementBodySchema,
} from './announcements.schemas.js';
import {
  archiveAnnouncement,
  createAnnouncement,
  listAnnouncements,
  listMyAnnouncements,
  publishAnnouncement,
  updateAnnouncement,
} from './announcements.service.js';

const idOf = (req: Request) => parseIdParam(req.params, 'Announcement');

export async function listAnnouncementsHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await listAnnouncements(listAnnouncementsQuerySchema.parse(req.query)));
}

export async function createAnnouncementHandler(req: Request, res: Response): Promise<void> {
  const body = createAnnouncementBodySchema.parse(req.body);
  res.status(201).json({ announcement: await createAnnouncement(body) });
}

export async function updateAnnouncementHandler(req: Request, res: Response): Promise<void> {
  const id = idOf(req);
  const body = updateAnnouncementBodySchema.parse(req.body);
  res.status(200).json({ announcement: await updateAnnouncement(id, body) });
}

// { announcement, emailed, warnings }
export async function publishAnnouncementHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await publishAnnouncement(idOf(req)));
}

export async function archiveAnnouncementHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json({ announcement: await archiveAnnouncement(idOf(req)) });
}

export async function listMyAnnouncementsHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await listMyAnnouncements(getTenantId(req)));
}
