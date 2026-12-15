import { formPostRoute } from '@taktic/shared';
import { requestActivationResend } from '../request-activation';

/**
 * `POST /login/aktivasyon/submit` — "etkinleştirme bağlantısını yeniden gönder".
 *
 * A fixed URL rather than a Server Action id, so the form survives a deploy.
 * See @taktic/shared's form-post and ../request-activation.ts.
 */
export const POST = formPostRoute(requestActivationResend, '/login/aktivasyon');
