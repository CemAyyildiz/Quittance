import type { Application, NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '../utils/api-errors';
import { VerifyErrorCode } from '../utils/verify-errors';
import { asyncHandler } from '../middleware/async-handler';
import memoryStorage from '../storage/memory-storage';
import { verifySellerSession } from './seller-session';
import {
  ROUTE_POLICIES,
  findRoutePolicy,
  isDevOnlyPolicy,
  type RoutePolicy,
} from './route-policy';

declare global {
  namespace Express {
    interface Request {
      sellerPublicKey?: string;
      routeId?: string;
    }
  }
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * One middleware that enforces every route policy.
 * Handlers no longer read `sellerPublicKey` for authorization.
 */
export function authorize(policy: RoutePolicy): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (policy === 'public' || policy === 'payer') {
      // Attach identity when a session is present, but never require it.
      const seller = verifySellerSession(req);
      if (seller) {
        req.sellerPublicKey = seller;
      }
      next();
      return;
    }

    if (policy === 'dev-only') {
      if (isProduction()) {
        next(new AppError('ENDPOINT_NOT_FOUND'));
        return;
      }
      next();
      return;
    }

    const seller = verifySellerSession(req);
    if (!seller) {
      next(new AppError('UNAUTHORIZED'));
      return;
    }
    req.sellerPublicKey = seller;

    if (policy === 'seller-owner' && typeof req.params?.id === 'string') {
      const invoice = memoryStorage.getInvoiceById(req.params.id);
      // Missing and foreign invoices answer the same 404.
      if (!invoice || invoice.sellerPublicKey !== seller) {
        next(new AppError(VerifyErrorCode.INVOICE_NOT_FOUND));
        return;
      }
    }

    next();
  };
}

type Handler = (req: Request, res: Response, next: NextFunction) => unknown;

/**
 * Registers a route from the policy table. Refuses any id that has no policy,
 * and never registers `dev-only` routes in production.
 */
export function registerRoute(
  app: Application,
  routeId: string,
  handler: Handler,
  middlewares: RequestHandler[] = [],
): void {
  const definition = findRoutePolicy(routeId);
  if (!definition) {
    throw new Error(`Route "${routeId}" is not declared in route-policy.ts`);
  }
  if (isDevOnlyPolicy(definition.policy) && isProduction()) {
    return;
  }
  const wrapped = asyncHandler(async (req, res, next) => {
    req.routeId = definition.id;
    await handler(req, res, next);
  });
  const method = definition.method.toLowerCase() as 'get' | 'post' | 'put';
  app[method](
    definition.path,
    authorize(definition.policy),
    ...middlewares,
    wrapped,
  );
}

interface RegisteredRoute {
  method: string;
  path: string;
}

function normalizePath(value: string): string {
  const withLeading = value.startsWith('/') ? value : `/${value}`;
  return withLeading.length > 1 ? withLeading.replace(/\/+$/, '') : withLeading;
}

function mountPathFromRegExp(regexp: RegExp | undefined): string {
  if (!regexp) return '';
  const match = /^\^(.*?)\/\?\(\?=/.exec(regexp.source);
  if (!match) return '';
  return match[1].replace(/\\\//g, '/').replace(/\\$/, '');
}

/** Walk the Express router stack and list every registered route. */
export function collectRegisteredRoutes(app: Application): RegisteredRoute[] {
  const routes: RegisteredRoute[] = [];

  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path)
          ? layer.route.path
          : [layer.route.path];
        for (const routePath of paths) {
          for (const [method, enabled] of Object.entries(layer.route.methods)) {
            if (!enabled) continue;
            const full = prefix
              ? `${prefix}${routePath === '/' ? '' : routePath}`
              : routePath;
            routes.push({
              method: method.toUpperCase(),
              path: normalizePath(full),
            });
          }
        }
      } else if (layer.handle?.stack) {
        const mount = mountPathFromRegExp(layer.regexp);
        const nextPrefix = mount ? normalizePath(`${prefix}${mount}`) : prefix;
        walk(layer.handle.stack, nextPrefix);
      }
    }
  };

  const appStack = (app as unknown as { _router?: { stack: any[] } })._router?.stack ?? [];
  walk(appStack, '');
  return routes;
}

function routeKey(route: RegisteredRoute): string {
  return `${route.method} ${normalizePath(route.path)}`;
}

/**
 * Startup check: every registered route must be in the policy table and every
 * table route (except dev-only in production) must be registered.
 */
export function assertRoutePolicyCoverage(app: Application): void {
  const registered = new Set(collectRegisteredRoutes(app).map(routeKey));
  const declared = new Set(
    ROUTE_POLICIES.filter((route) => !(isDevOnlyPolicy(route.policy) && isProduction())).map(
      (route) => routeKey({ method: route.method, path: route.path }),
    ),
  );

  const missingFromTable = [...registered].filter((key) => !declared.has(key));
  const notRegistered = [...declared].filter((key) => !registered.has(key));

  if (missingFromTable.length > 0 || notRegistered.length > 0) {
    throw new Error(
      'Route policy mismatch: ' +
        [
          missingFromTable.length ? `registered without policy: ${missingFromTable.join(', ')}` : '',
          notRegistered.length ? `declared but not registered: ${notRegistered.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('; '),
    );
  }
}

export default { authorize, registerRoute, assertRoutePolicyCoverage, collectRegisteredRoutes };
