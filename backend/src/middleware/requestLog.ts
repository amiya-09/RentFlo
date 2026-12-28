import { AsyncResource } from 'node:async_hooks';
import type { RequestHandler } from 'express';

// One line per finished request (piece 80): the method, which route, the status, how long it took
// and which role asked. tagLogs() puts the trace id in front.
//
// Nothing the caller typed: the route's pattern ("/api/v1/invoices/:id/void") and not the address
// they sent, which can hold a search for somebody's name. No IP address and no user id either.
export const requestLog: RequestHandler = (req, res, next) => {
  const started = performance.now();
  // Express sets req.route when a route matches, and req.baseUrl ("/api/v1/invoices") is right only
  // until an error leaves the router again. So the pattern is noted at the moment it's set.
  let pattern = 'no route';
  let matched: { path: string } | undefined;
  Object.defineProperty(req, 'route', {
    configurable: true,
    get: () => matched,
    set: (route: { path: string }) => {
      matched = route;
      pattern = req.baseUrl + (route.path === '/' ? '' : route.path);
    },
  });
  const write = () => {
    const status = res.writableFinished ? res.statusCode : 'no answer: the caller hung up';
    if (pattern === '/health' && status === 200) return; // asked every few seconds
    const ms = Math.round(performance.now() - started);
    console.log(`${req.method} ${pattern} ${status} ${ms} ms ${req.auth?.role ?? 'nobody'}`);
  };
  // 'close' and not 'finish': it also comes when the caller hung up before the answer. bind():
  // an event's listener otherwise runs outside the request, without its trace id.
  res.on('close', AsyncResource.bind(write));
  next();
};
