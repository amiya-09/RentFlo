import { validationFailed } from '../../lib/AppError.js';
import { dayLabel, toDateOnly } from '../../lib/dates.js';
import { inSnapshot, ownerClock, periodFor } from '../analytics/analytics.service.js';
import type { ReportDocument } from './reportDocument.js';
import { REPORTS } from './reports.build.js';
import type { ReportQuery, ReportType } from './reports.schemas.js';

// GET /reports/:type: what the report says. Never from the cache: a file is kept and handed to
// an accountant, so it's read fresh each time.
export async function buildReport(
  type: ReportType,
  query: ReportQuery,
): Promise<{ report: ReportDocument; filename: string }> {
  const clock = await ownerClock();
  const today = toDateOnly(clock.today);
  // The tenant list is about now. A date range would suggest it shows who lived there then.
  if (type === 'tenants' && query.from !== undefined) {
    throw validationFailed([
      { path: ['from'], message: 'The tenant list has no dates: it shows the tenants of today.' },
    ]);
  }
  const period = periodFor(query, clock.today);
  const { title, build } = REPORTS[type];
  return inSnapshot(clock, async (snapshot) => {
    const { notes, tables } = await build(snapshot, period);
    const settings = await snapshot.db.appSettings.findUnique({
      where: { id: 1 },
      select: { businessName: true },
    });
    const isNow = type === 'tenants';
    return {
      report: {
        title,
        period: isNow
          ? `On ${dayLabel(clock.today)}`
          : `${dayLabel(period.from)} to ${dayLabel(period.to)}`,
        business: settings?.businessName ?? 'RentFlo',
        prepared: `Prepared on ${dayLabel(clock.today)}.`,
        notes,
        tables,
      },
      filename: isNow
        ? `${type}-${today}`
        : `${type}-${toDateOnly(period.from)}-to-${toDateOnly(period.to)}`,
    };
  });
}
