import { Request, Response, NextFunction } from 'express';
import { Registry, Counter, Histogram, collectDefaultMetrics } from 'prom-client';

export const metricsRegistry = new Registry();
collectDefaultMetrics({ register: metricsRegistry });
const requests = new Counter({
  name: 'http_requests_total', help: 'Completed HTTP requests (excluding metrics).',
  labelNames: ['method', 'status_code'], registers: [metricsRegistry],
});
const duration = new Histogram({
  name: 'http_request_duration_seconds', help: 'HTTP request duration in seconds.',
  labelNames: ['method'], buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

export function observeRequest(req: Request, res: Response, next: NextFunction) {
  if (req.path === '/metrics') return next();
  const stop = duration.startTimer({ method: req.method });
  res.once('finish', () => {
    // No URLs, IDs ni datos personales como labels: cardinalidad acotada.
    requests.inc({ method: req.method, status_code: String(res.statusCode) });
    stop();
  });
  next();
}
