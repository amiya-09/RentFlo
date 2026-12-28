import cors from 'cors';
import express, { Router } from 'express';
import { env } from './config/env.js';
import { requestContext } from './lib/requestContext.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestLog } from './middleware/requestLog.js';
import { analyticsRouter } from './modules/analytics/analytics.routes.js';
import { announcementsRouter } from './modules/announcements/announcements.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { dashboardRouter } from './modules/dashboard/dashboard.routes.js';
import { depositsRouter } from './modules/deposits/deposits.routes.js';
import { documentsRouter } from './modules/documents/documents.routes.js';
import { expensesRouter } from './modules/expenses/expenses.routes.js';
import { healthRouter } from './modules/health/health.routes.js';
import { invoicesRouter } from './modules/invoices/invoices.routes.js';
import { auditLogsRouter, notificationLogsRouter } from './modules/logs/logs.routes.js';
import { maintenanceRouter } from './modules/maintenance/maintenance.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { buildingsRouter } from './modules/property/buildings.routes.js';
import { flatsRouter } from './modules/property/flats.routes.js';
import { leasesRouter } from './modules/leases/leases.routes.js';
import { meRouter } from './modules/me/me.routes.js';
import { floorsRouter } from './modules/property/floors.routes.js';
import { razorpayRefundsRouter } from './modules/refunds/razorpayRefunds.routes.js';
import { reportsRouter } from './modules/reports/reports.routes.js';
import { settingsRouter } from './modules/settings/settings.routes.js';
import { tenantsRouter } from './modules/tenants/tenants.routes.js';
import { webhookEventsRouter } from './modules/webhooks/webhookEvents.routes.js';
import { webhooksRouter } from './modules/webhooks/webhooks.routes.js';

export const app = express();

// Which X-Forwarded-For entry counts as the client's IP (req.ip). See TRUST_PROXY in env.ts.
app.set('trust proxy', env.TRUST_PROXY);

// First, so that everything after it, errors included, belongs to a request.
app.use(requestContext);
if (env.NODE_ENV !== 'test') {
  app.use(requestLog); // thousands of lines in the tests' output would hide what matters there
}

// credentials: true lets a frontend on another origin (in production) send and receive
// the refresh cookie. In dev the Vite proxy makes everything same-origin anyway.
// exposedHeaders: a page on another origin can read only a few "safe" response headers;
// Retry-After isn't one, so without this the UI couldn't count down after a 429 or 503.
app.use(cors({ origin: env.CORS_ORIGIN, credentials: true, exposedHeaders: ['Retry-After'] }));
// Before express.json(), which would replace the raw bytes a webhook's signature covers.
app.use('/api/v1/webhooks', webhooksRouter);
app.use(express.json());

// Health stays outside the versioned API: load balancers and uptime checks use it.
app.use('/health', healthRouter);

// Every API route lives under /api/v1 (ARCHITECTURE.md §5).
const apiV1 = Router();
apiV1.use('/auth', authRouter); // also the refresh cookie's Path: see refreshCookie.ts
apiV1.use('/tenants', tenantsRouter);
apiV1.use('/buildings', buildingsRouter);
apiV1.use('/floors', floorsRouter);
apiV1.use('/flats', flatsRouter);
apiV1.use('/leases', leasesRouter);
apiV1.use('/settings', settingsRouter);
apiV1.use('/invoices', invoicesRouter);
apiV1.use('/payments', paymentsRouter);
apiV1.use('/deposits', depositsRouter);
apiV1.use('/razorpay-refunds', razorpayRefundsRouter);
apiV1.use('/dashboard', dashboardRouter);
apiV1.use('/maintenance', maintenanceRouter);
apiV1.use('/expenses', expensesRouter);
apiV1.use('/announcements', announcementsRouter);
apiV1.use('/documents', documentsRouter);
apiV1.use('/analytics', analyticsRouter);
apiV1.use('/reports', reportsRouter);
apiV1.use('/audit-logs', auditLogsRouter);
apiV1.use('/notification-logs', notificationLogsRouter);
apiV1.use('/webhook-events', webhookEventsRouter);
apiV1.use('/me', meRouter); // the tenant portal
app.use('/api/v1', apiV1);

// Order matters: these must come after all routes.
app.use(notFoundHandler);
app.use(errorHandler);
