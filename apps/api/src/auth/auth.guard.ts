import { CanActivate, ExecutionContext, Injectable, SetMetadata, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from './auth.service';
import { AppError } from '../common/errors';
import { AuthContext } from './context';

export const PUBLIC = 'cbos:public';
export const Public = () => SetMetadata(PUBLIC, true);
export const Ctx = createParamDecorator((_: unknown, ec: ExecutionContext): AuthContext => ec.switchToHttp().getRequest().auth);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly auth: AuthService, private readonly reflector: Reflector) {}
  async canActivate(ec: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [ec.getHandler(), ec.getClass()])) return true;
    const req = ec.switchToHttp().getRequest();
    const h: string | undefined = req.headers['authorization'];
    if (!h?.startsWith('Bearer ')) throw new AppError(401, 'UNAUTHENTICATED', 'Missing bearer token');
    req.auth = await this.auth.authenticate(h.slice(7), req.ip);
    return true;
  }
}
