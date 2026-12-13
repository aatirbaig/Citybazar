import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { DomainError } from '@cbos/domain';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
  }
}
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (msg = 'You do not have permission for this action') => new AppError(403, 'FORBIDDEN', msg);
export const conflict = (code: string, msg: string, details?: unknown) => new AppError(409, code, msg, details);
export const badRequest = (code: string, msg: string, details?: unknown) => new AppError(400, code, msg, details);

const DOMAIN_STATUS: Record<string, number> = { INSUFFICIENT_STOCK: 409 };

/** Maps any error to a stable JSON shape: { error: { code, message, details } } */
export function toHttp(err: unknown): { status: number; body: { error: { code: string; message: string; details?: unknown } } } {
  const wrap = (status: number, code: string, message: string, details?: unknown) => ({ status, body: { error: { code, message, details } } });
  if (err instanceof AppError) return wrap(err.status, err.code, err.message, err.details);
  if (err instanceof DomainError) return wrap(DOMAIN_STATUS[err.code] ?? 422, err.code, err.message, err.details);
  if (err instanceof ZodError) return wrap(400, 'VALIDATION_FAILED', 'Request validation failed', err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  if (err instanceof HttpException) return wrap(err.getStatus(), 'HTTP_ERROR', err.message);
  const pg = err as { code?: string; constraint?: string; message?: string };
  if (pg && typeof pg.code === 'string') {
    if (pg.code === '23514' && (pg.constraint === 'stock_balances_quantity_check' || pg.constraint === 'reserved_within_quantity')) {
      return wrap(409, 'INSUFFICIENT_STOCK', 'Insufficient stock: the movement would make stock negative or consume reserved stock');
    }
    if (pg.code === '23505') return wrap(409, 'DUPLICATE', 'A record with the same unique key already exists', { constraint: pg.constraint });
    if (pg.code === '23503') return wrap(400, 'INVALID_REFERENCE', 'Referenced record does not exist in this organisation', { constraint: pg.constraint });
    if (pg.code === '23514') return wrap(422, 'CONSTRAINT_VIOLATION', 'Business rule violated', { constraint: pg.constraint });
    if (pg.code === '42501') return wrap(403, 'FORBIDDEN', 'Operation not permitted');
    if (pg.code === '22P02') return wrap(400, 'INVALID_ID', 'Malformed identifier');
  }
  return wrap(500, 'INTERNAL', 'Internal server error');
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    const { status, body } = toHttp(exception);
    if (status >= 500) console.error(exception);
    res.status(status).json(body);
  }
}
