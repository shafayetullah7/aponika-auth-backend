import { timingSafeEqual } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';

export function assertHostedCsrf(request: Pick<Request, 'cookies' | 'headers'>, cookieName: string): void {
  const cookie: unknown = request.cookies?.[cookieName];
  const header = request.headers['x-xsrf-token'];
  if (typeof cookie !== 'string' || typeof header !== 'string' || !cookie || cookie.length > 256 || header.length > 256) {
    throw new ForbiddenException('Invalid CSRF token');
  }
  const left = Buffer.from(cookie);
  const right = Buffer.from(header);
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    throw new ForbiddenException('Invalid CSRF token');
  }
}
