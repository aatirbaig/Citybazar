import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { AuthService } from './auth.service';
import { Ctx, Public } from './auth.guard';
import { AuthContext } from './context';
import { parse, z } from '../common/validation';
import { RateLimiter } from './rate-limit';

const LoginBody = z.object({ orgCode: z.string().min(2), username: z.string().min(3), password: z.string().min(1) });
const limiter = new RateLimiter(20, 60_000);

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body() body: unknown, @Req() req: { ip?: string; headers: Record<string, string> }) {
    const b = parse(LoginBody, body);
    limiter.check(`${req.ip}:${b.orgCode}:${b.username}`);
    return this.auth.login(b.orgCode, b.username, b.password, { ip: req.ip, userAgent: req.headers['user-agent'] });
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Ctx() ctx: AuthContext) {
    return this.auth.logout(ctx);
  }

  @Get('me')
  me(@Ctx() ctx: AuthContext) {
    return { userId: ctx.userId, username: ctx.username, orgId: ctx.orgId, permissions: ctx.permissions,
      locations: Object.fromEntries(ctx.permissions.map((p) => [p, ctx.locationsFor(p) ?? '*'])) };
  }
}
