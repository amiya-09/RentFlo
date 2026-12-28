import type { Request, Response } from 'express';
import { notFound, ServerBusyError } from '../../lib/AppError.js';
import { createLine, LineError } from '../../lib/oneAtATime.js';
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

// One report at a time (piece 84). Drawing one keeps this process's only thread busy, so ten
// together aren't faster than ten in a row, and while they waited for the thread their transactions
// ran out of time. The longest takes 0.8 s with five years of data (npm run bench).
//
// workMs is shorter than waitMs, so whoever stands behind a report that hangs still gets a turn.
export const REPORT_LINE = { waiting: 10, waitMs: 20_000, workMs: 15_000 };
const reportLine = createLine(REPORT_LINE);

// 200, the file. A type we don't have is a 404, like any other address that doesn't exist.
export async function getReportHandler(req: Request, res: Response): Promise<void> {
  const params = reportParamsSchema.safeParse(req.params);
  if (!params.success) {
    throw notFound('Report');
  }
  const query = reportQuerySchema.parse(req.query);
  const { type, render } = FORMATS[query.format];
  const left = whenGone(res);
  try {
    // Everything that needs the database is inside: nobody waits while holding a connection.
    const { file, filename } = await reportLine.run(async () => {
      const { report, filename } = await buildReport(params.data.type, query);
      if (left.aborted) throw new LineError('LEFT'); // no need to draw it
      return { file: await render(report), filename };
    }, left);
    res
      .status(200)
      .set({
        'Content-Type': type,
        'Content-Disposition': `attachment; filename="${filename}.${query.format}"`,
        'Cache-Control': 'no-store',
      })
      .send(file);
  } catch (err) {
    if (!(err instanceof LineError)) throw err;
    if (err.reason === 'LEFT') return; // nobody is there to answer
    console.error(`Report ${params.data.type} (${query.format}) not made: ${err.reason}`);
    throw new ServerBusyError(
      err.reason === 'TOO_LONG'
        ? 'This report is taking too long. Try again, or choose fewer months.'
        : 'Other reports are being made right now. Try again in a few seconds.',
    );
  }
}

// Aborted when the connection closes. Also after the answer was sent, when nobody listens any more.
function whenGone(res: Response): AbortSignal {
  const gone = new AbortController();
  if (res.closed)
    gone.abort(); // before we got here: 'close' won't come again
  else res.once('close', () => gone.abort());
  return gone.signal;
}
