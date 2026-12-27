import type { Request, Response } from 'express';
import { rangeQuerySchema, summaryQuerySchema, trendQuerySchema } from './analytics.schemas.js';
import { getExpensesBreakdown, getOccupancy, getSummary, getTrend } from './analytics.service.js';

// 200 { month, billedPaise, cash, income, … } (AnalyticsSummary)
export async function getSummaryHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await getSummary(summaryQuerySchema.parse(req.query)));
}

// 200 { months }, oldest first, the current month last.
export async function getTrendHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await getTrend(trendQuerySchema.parse(req.query)));
}

// 200 { from, to, total, buildings }
export async function getOccupancyHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await getOccupancy(rangeQuerySchema.parse(req.query)));
}

// 200 { from, to, totalPaise, categories }
export async function getExpensesBreakdownHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await getExpensesBreakdown(rangeQuerySchema.parse(req.query)));
}
