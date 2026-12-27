import type { Request, Response } from 'express';
import { notFound } from '../../lib/AppError.js';
import { renderExcel } from './reports.excel.js';
import { renderReportPdf } from './reports.pdf.js';
import { reportParamsSchema, reportQuerySchema } from './reports.schemas.js';
import { buildReport } from './reports.service.js';

const FORMATS = {
  pdf: { type: 'application/pdf', render: renderReportPdf },
  xlsx: {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    render: renderExcel,
  },
} as const;

// 200, the file. A type we don't have is a 404, like any other address that doesn't exist.
export async function getReportHandler(req: Request, res: Response): Promise<void> {
  const params = reportParamsSchema.safeParse(req.params);
  if (!params.success) {
    throw notFound('Report');
  }
  const query = reportQuerySchema.parse(req.query);
  const { report, filename } = await buildReport(params.data.type, query);
  const { type, render } = FORMATS[query.format];
  const file = await render(report);
  res
    .status(200)
    .set({
      'Content-Type': type,
      'Content-Disposition': `attachment; filename="${filename}.${query.format}"`,
      'Cache-Control': 'no-store',
    })
    .send(file);
}
