import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { CustomerActivationService } from '../customer-activation/customer-activation.service';
import { EmailVerificationService } from '../email-verification/email-verification.service';
import { AuthService } from './auth.service';
import { AccountIdentityConflictException } from './auth.errors';
import { AuthThrottlerGuard } from './auth.throttler';
import { clearSessionCookie, getSessionIdFromRequest, sessionCookie } from './cookie';
import { LoginDto } from './dto/login.dto';
import { RequestActivationResendDto } from './dto/request-activation-resend.dto';
import { TurnstileAction } from '../turnstile/turnstile.decorators';
import { TurnstileGuard } from '../turnstile/turnstile.guard';
import { TURNSTILE_ACTIONS } from '../turnstile/turnstile.constants';
import { RegisterDto } from './dto/register.dto';
import { StaffAuthenticatorService } from './staff-authenticator.service';

/** Signals the client that this e-mail needs mailbox verification, not a password. */
export const ACTIVATION_REQUIRED_CODE = 'ACTIVATION_REQUIRED';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(CustomerActivationService)
    private readonly activationService: CustomerActivationService,
    @Inject(EmailVerificationService)
    private readonly emailVerification: EmailVerificationService,
    @Inject(StaffAuthenticatorService)
    private readonly staffAuthenticator: StaffAuthenticatorService,
  ) {}

  /**
   * SEC-AUTH-ABUSE-001: the web and the admin panel sign in here alike, under
   * the same rules — the address throttle, a Turnstile token minted for
   * `login`, then the persistent attempt scopes inside AuthService.login.
   */
  @Post('login')
  @UseGuards(AuthThrottlerGuard, TurnstileGuard)
  @TurnstileAction(TURNSTILE_ACTIONS.login)
  async login(@Body() dto: LoginDto, @Req() request: any, @Res({ passthrough: true }) response: any) {
    const result = await this.authService.login(dto, {
      ipAddress: request.ip ?? null,
      userAgent: request.headers?.['user-agent'] ?? null,
      currentSessionId: getSessionIdFromRequest(request),
    });
    if ('mfaRequired' in result.user) await this.staffAuthenticator.mailSetupCode(result.sessionId);

    response.setHeader(
      'Set-Cookie',
      sessionCookie(result.sessionId, result.expiresAt, result.rememberMe),
    );
    return result.user;
  }

  @Post('register-customer')
  @UseGuards(AuthThrottlerGuard, TurnstileGuard)
  @TurnstileAction(TURNSTILE_ACTIONS.register)
  async registerCustomer(
    @Body() dto: RegisterDto,
    @Req() request: any,
    @Res({ passthrough: true }) response: any,
  ) {
    let result;
    try {
      result = await this.authService.registerCustomer(dto, {
        ipAddress: request.ip ?? null,
        userAgent: request.headers?.['user-agent'] ?? null,
        currentSessionId: getSessionIdFromRequest(request),
      });
    } catch (error) {
      if (error instanceof AccountIdentityConflictException && error.field !== null) {
        // The address — or the number — may belong to an account the platform
        // auto-created for a guest service request. Those have no password, so
        // instead of a dead-end "already registered" we re-send the activation
        // link. It goes to the address the account has on file and never to
        // the one just typed: a number typed next to a stranger's address must
        // not mail that stranger a way into the account. The response never
        // carries the token, so proving mailbox ownership stays mandatory and
        // this cannot be used to take over the account.
        const claim =
          error.field === 'email'
            ? await this.activationService.requestActivationForEmail(error.value ?? '')
            : await this.activationService.requestActivationForPhone(error.value ?? '');
        if (claim) {
          this.logRegisterConflict('CUSTOMER', ACTIVATION_REQUIRED_CODE, error.field);
          throw new ConflictException({
            statusCode: 409,
            code: ACTIVATION_REQUIRED_CODE,
            message:
              'Bu iletişim bilgileriyle daha önce talep oluşturulmuş. Hesabınızı etkinleştirmeniz için ' +
              'hesabınıza kayıtlı e-posta adresine bağlantı gönderildi.',
          });
        }
      }

      this.logRegisterRefusal('CUSTOMER', error);
      throw error;
    }

    // The account exists and the customer is signed in, so proving mailbox
    // ownership happens alongside — not in front of — the registration. The
    // call swallows its own failures for the same reason the guest activation
    // link does: a mail problem must not turn a completed registration into an
    // error the visitor sees.
    await this.emailVerification.issueForNewAccount(result.user.id);

    response.setHeader(
      'Set-Cookie',
      sessionCookie(result.sessionId, result.expiresAt, result.rememberMe),
    );
    return result.user;
  }

  @Post('register-provider')
  @UseGuards(AuthThrottlerGuard, TurnstileGuard)
  @TurnstileAction(TURNSTILE_ACTIONS.register)
  async registerProvider(
    @Body() dto: RegisterDto,
    @Req() request: any,
    @Res({ passthrough: true }) response: any,
  ) {
    let result;
    try {
      result = await this.authService.registerProvider(dto, {
        ipAddress: request.ip ?? null,
        userAgent: request.headers?.['user-agent'] ?? null,
        currentSessionId: getSessionIdFromRequest(request),
      });
    } catch (error) {
      this.logRegisterRefusal('PROVIDER', error);
      throw error;
    }

    // The same best-effort mailbox proof the customer registration starts
    // (AUTH-PROVIDER-CONTACT-001); the provider's mail is worded for the
    // panel they are about to set up.
    await this.emailVerification.issueForNewAccount(result.user.id);

    response.setHeader(
      'Set-Cookie',
      sessionCookie(result.sessionId, result.expiresAt, result.rememberMe),
    );
    return result.user;
  }

  /**
   * The sign-in screen's "send my activation link again" (TT-ACT-001).
   *
   * An account the platform created for a guest request has no password, so
   * signing in can only fail; this is the way out. Always the same 202 with the
   * same body — for an unknown address, an account that already has a
   * password, the other kind of account, a link held back by the cooldown, a
   * mail the transport refused — so it tells nobody whether an address is
   * registered or in what state. The link goes to the address on the account,
   * which is the address typed, and never comes back over HTTP.
   *
   * Session-less, so behind the address throttle and a Turnstile token of its
   * own action, like the password reset beside it; the per-account cooldown and
   * budget in CustomerActivationService bound what any number of clients can
   * do to one mailbox.
   */
  @Post('activation/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(AuthThrottlerGuard, TurnstileGuard)
  @TurnstileAction(TURNSTILE_ACTIONS.activationResend)
  async resendActivation(@Body() dto: RequestActivationResendDto) {
    try {
      await this.activationService.requestActivationForEmail(dto.email, 'resend');
    } catch (error) {
      // Best effort by design: the answer must not change with the outcome.
      // The service has already logged the trigger without the address.
      this.logger.error(
        'activation resend: failed to issue activation link',
        error instanceof Error ? error.stack : String(error),
      );
    }

    return { status: 'accepted' as const };
  }

  /**
   * One line per registration refused with 409 (TT-ACT-001): the code the
   * visitor got, the kind of account being registered, and — for an identity
   * conflict — which of the two identifiers collided (`both` when each
   * matched a different account). Never the address, number, name or token.
   */
  private logRegisterConflict(
    accountKind: 'CUSTOMER' | 'PROVIDER',
    code: string,
    field: 'email' | 'phone' | null | undefined,
  ) {
    const fieldLabel = field === undefined ? 'none' : (field ?? 'both');
    this.logger.log(`auth register outcome=${code} accountKind=${accountKind} field=${fieldLabel}`);
  }

  private logRegisterRefusal(accountKind: 'CUSTOMER' | 'PROVIDER', error: unknown) {
    if (!(error instanceof ConflictException)) return;
    const body = error.getResponse();
    const code =
      typeof body === 'object' && body !== null && typeof (body as { code?: unknown }).code === 'string'
        ? (body as { code: string }).code
        : 'CONFLICT';
    this.logRegisterConflict(
      accountKind,
      code,
      error instanceof AccountIdentityConflictException ? error.field : undefined,
    );
  }

  @Post('logout')
  async logout(@Req() request: any, @Res({ passthrough: true }) response: any) {
    await this.authService.logout(getSessionIdFromRequest(request));
    response.setHeader('Set-Cookie', clearSessionCookie());
    return { ok: true };
  }

  @Get('me')
  async me(@Req() request: any) {
    const user = await this.authService.getUserForSession(getSessionIdFromRequest(request));
    if (!user) {
      throw new UnauthorizedException('Authentication required');
    }

    return user;
  }

  /**
   * How much life this session has left, and by which clock.
   *
   * A read, and only a read: it deliberately does not record activity, so a tab
   * polling it cannot keep an unattended browser signed in. That is what makes
   * the idle warning possible at all — the countdown has to be able to reach
   * zero while somebody is away from the keyboard.
   *
   * It carries no personal data: two timestamps, the policy's own durations and
   * the server's clock. The clock is the point — the client measures against
   * the clock that will actually decide, not against its own.
   */
  @Get('session')
  async session(@Req() request: any) {
    const status = await this.authService.getSessionStatus(getSessionIdFromRequest(request));
    if (!status) {
      throw new UnauthorizedException('Authentication required');
    }

    return status;
  }

  /**
   * Records activity, and returns the window that was just extended.
   *
   * Behind the "stay signed in" button and behind the throttled heartbeat real
   * interaction produces. It can only move the idle mark; the absolute expiry
   * is never rewritten, so no amount of calling this makes a session immortal.
   */
  @Post('session/touch')
  async touchSession(@Req() request: any) {
    const status = await this.authService.touchSession(getSessionIdFromRequest(request));
    if (!status) {
      throw new UnauthorizedException('Authentication required');
    }

    return status;
  }
}
