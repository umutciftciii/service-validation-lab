import { Body, Controller, Get, Header, HttpCode, HttpStatus, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { AdminAccessGuard } from './admin-access.guard';
import { CurrentUser } from './auth.decorators';
import { AuthGuard } from './auth.guard';
import { AuthThrottlerGuard } from './auth.throttler';
import type { AuthUser } from './auth.types';
import { clearSessionCookie, getSessionIdFromRequest, sessionCookie } from './cookie';
import { MfaCodeDto } from './dto/mfa-code.dto';
import { StaffAuthenticatorService } from './staff-authenticator.service';

/**
 * ADMIN-MFA-001. The first four routes answer to a pending staff session — a
 * password accepted, no code yet — and to nothing else; the last two to a
 * staff member who is fully signed in, about their own account.
 */
@Controller('auth/mfa')
export class StaffAuthenticatorController {
  constructor(@Inject(StaffAuthenticatorService) private readonly service: StaffAuthenticatorService) {}

  /** Carries the secret and the recovery codes while they are being set up. */
  @Get()
  @Header('Cache-Control', 'no-store')
  status(@Req() request: any) {
    return this.service.status(getSessionIdFromRequest(request));
  }

  /** The code mailed to the account, before an authenticator is shown to it. */
  @Post('setup-code')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard)
  async setupCode(@Body() dto: MfaCodeDto, @Req() request: any) {
    await this.service.confirmSetupCode(getSessionIdFromRequest(request), dto.code);
    return { ok: true };
  }

  @Post('enrol')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard)
  async enrol(@Body() dto: MfaCodeDto, @Req() request: any, @Res({ passthrough: true }) response: any) {
    return signIn(response, await this.service.confirmEnrolment(getSessionIdFromRequest(request), dto.code));
  }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard)
  async verify(@Body() dto: MfaCodeDto, @Req() request: any, @Res({ passthrough: true }) response: any) {
    return signIn(response, await this.service.verify(getSessionIdFromRequest(request), dto.code));
  }

  @Get('authenticator')
  @UseGuards(AuthGuard, AdminAccessGuard)
  own(@CurrentUser() user: AuthUser) {
    return this.service.summary(user.id);
  }

  @Post('authenticator/reset')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthThrottlerGuard, AuthGuard, AdminAccessGuard)
  async resetOwn(@Body() dto: MfaCodeDto, @CurrentUser() user: AuthUser, @Res({ passthrough: true }) response: any) {
    await this.service.resetOwn(user.id, dto.code);
    response.setHeader('Set-Cookie', clearSessionCookie());
    return { ok: true };
  }
}

function signIn(response: any, session: { sessionId: string; expiresAt: Date; rememberMe: boolean }) {
  response.setHeader('Set-Cookie', sessionCookie(session.sessionId, session.expiresAt, session.rememberMe));
  return { ok: true };
}
