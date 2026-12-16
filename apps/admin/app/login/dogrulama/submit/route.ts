import { formPostRoute } from '@taktic/shared';
import { confirmSecondStep } from '../second-step';

/** `POST /login/dogrulama/submit` — a fixed URL, like the sign-in form's own. */
export const POST = formPostRoute(confirmSecondStep, '/login/dogrulama');
