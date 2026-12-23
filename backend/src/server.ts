import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { requestId } from './middleware/request-id';
import logger from './utils/log';
import { requestLogging } from './middleware/request-logging';
import { metricsHandler } from './utils/metrics';
import routes from './routes';
import { parseCorsOrigin } from './utils/cors-origin';
import { pool } from './config/database';
import { validateStellarConfig } from './config/stellar';
import paymentMonitorService from './services/payment-monitor.service';

// Load environment variables
dotenv.config();

const app: Application = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors({
  origin: parseCorsOrigin(process.env.FRONTEND_URL, 'http://localhost:3000'),
  credentials: true,
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(requestId);

// One structured line per request on completion (status, duration, size).
app.use(requestLogging);
app.get('/metrics', metricsHandler);

// API routes
app.use('/api', routes);

// Root endpoint
app.get('/', (req: Request, res: Response) => {
  res.json({
    name: 'Quittance API',
    version: '1.0.0',
    status: 'running',
    documentation: '/api/health',
  });
});

app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  logger.error('Unhandled error', { err });
  res.status(500).json({
    success: false,
    error: err.message || 'Internal server error',
  });
});

app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error: 'Endpoint not found',
  });
});

async function initialize() {
  try {
    logger.info('Starting server');
    await pool.query('SELECT NOW()');
    logger.info('Database connected');
    validateStellarConfig();
    paymentMonitorService.start();
    app.listen(PORT, () => {
      logger.info('Server listening', { port: Number(PORT), api: `http://localhost:${PORT}/api` });
    });
  } catch (error) {
    logger.error('Failed to start', { err: error });
    process.exit(1);
  }
}

process.on('SIGTERM', async () => {
  logger.info('Shutting down');
  paymentMonitorService.stop();
  await pool.end();
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('Shutting down');
  paymentMonitorService.stop();
  await pool.end();
  process.exit(0);
});

// Start application
initialize();

export default app;

