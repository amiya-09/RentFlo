import { env } from './config/env.js';
import './config/mailEnv.js'; // the same check for the email settings
import './config/razorpayEnv.js'; // only to check the keys at startup: exits if one is missing or live
import { cloudinaryEnv } from './config/cloudinaryEnv.js';
import { app } from './app.js';
import { prisma } from './lib/prisma.js';
import { redis } from './lib/redis.js';
import { safeError } from './lib/safeError.js';
import { tagLogs } from './lib/tagLogs.js';

tagLogs();

const server = app.listen(env.PORT, () => {
  console.log(`API listening on http://localhost:${env.PORT} (${env.NODE_ENV})`);
  if (cloudinaryEnv === null) {
    console.log('No CLOUDINARY_ settings: uploading and opening files is switched off.');
  }
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);

  // Safety net: force exit if something hangs.
  setTimeout(() => process.exit(1), 10_000).unref();

  try {
    // Stop accepting new connections; resolves once in-flight requests finish.
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections();
    });
    await prisma.$disconnect();
    await redis.quit();
    process.exit(0);
  } catch (err) {
    console.error('Error during shutdown:', safeError(err));
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
