import { Controller, Headers, HttpCode, HttpStatus, Inject, Post, Req } from '@nestjs/common';
import { ResendWebhookService } from './resend-webhook.service';

/**
 * F4 — where Resend reports what became of a message. Public like the payment
 * webhook and guarded the same way: a signature over the exact bytes
 * (`req.rawBody`). 404 where no secret is configured, 401 for a bad signature,
 * 503 for a message id that is not written yet (the provider retries), 200 with
 * one status word for everything else.
 */
@Controller()
export class ResendWebhookController {
  constructor(@Inject(ResendWebhookService) private readonly webhooks: ResendWebhookService) {}

  @Post('notifications/resend/webhook')
  @HttpCode(HttpStatus.OK)
  handleDelivery(
    @Req() request: { rawBody?: Buffer },
    @Headers('svix-id') id?: string,
    @Headers('svix-timestamp') timestamp?: string,
    @Headers('svix-signature') signature?: string,
  ) {
    return this.webhooks.handle(request.rawBody, { id, timestamp, signature });
  }
}
