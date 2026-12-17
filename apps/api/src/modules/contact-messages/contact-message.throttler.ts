import { Injectable } from '@nestjs/common';
import { AuthThrottlerGuard } from '../auth/auth.throttler';

/** The contact form's own budget, by client address; see AuthThrottlerGuard. */
@Injectable()
export class ContactMessageThrottlerGuard extends AuthThrottlerGuard {
  protected readonly throttlerName = 'contact-messages';
}
