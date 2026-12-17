import type { Question, RouterSelection } from '../../../lib/api';
import { encodeRouterSelections } from '../../../lib/request-flow';
import { resolveRouterStepAction } from '../actions';
import { IconArrowRight } from '../../landing-icons';

/** Why the last answer did not move on; the words are `resolveRouterStepAction`'s. */
const REFUSALS: Record<string, string> = {
  kapali: 'Seçtiğiniz seçeneğe bağlı hizmet şu anda talep almıyor. Başka bir seçenekle devam edebilirsiniz.',
  degisti: 'Bu hizmetin adımları siz sayfadayken değişti. Lütfen seçiminizi yeniden yapın.',
  hata: 'Şu anda devam edilemedi. Lütfen birkaç dakika sonra tekrar deneyin.',
};

type RouterStepProps = {
  /** The router this screen asks for; where a refused answer comes back to. */
  categorySlug: string;
  /** The last answer's refusal, from the query string. */
  refusal?: string;
  /** Where the whole flow began — never this router, once there are two. */
  entryCategorySlug: string;
  /** The steps already taken, replayed so the API can re-walk them. */
  selections: RouterSelection[];
  question: Question;
};

/**
 * The one screen a ROUTER category has: a question whose answer decides which
 * service the customer actually needs.
 *
 * There is no request form here and no "category" field to post. The browser
 * sends the option that was clicked; the API looks it up in the stored routing
 * rules and answers with the next screen — which may be another router, and is
 * eventually a leaf's own form. A customer who edits the URL reaches a
 * refusal, not a request filed against a service they never chose.
 */
export function RouterStep({ categorySlug, refusal, entryCategorySlug, selections, question }: RouterStepProps) {
  const options = question.options ?? [];

  return (
    <form action={resolveRouterStepAction} className="form-card" data-testid="router-step">
      {refusal && REFUSALS[refusal] ? (
        <div className="notice cdash-notice-error" role="alert" data-testid="router-step-error">
          {REFUSALS[refusal]}
        </div>
      ) : null}
      <input type="hidden" name="categorySlug" value={categorySlug} />
      <input type="hidden" name="entryCategorySlug" value={entryCategorySlug} />
      <input type="hidden" name="routerSelections" value={encodeRouterSelections(selections)} />
      <input type="hidden" name="routerQuestionKey" value={question.key} />

      <section className="form-section">
        <h2>{question.label}</h2>
        {question.helpText ? <p className="form-section-subtitle">{question.helpText}</p> : null}

        <label className="form-row">
          <span>Seçiminiz *</span>
          <select name="routerOptionKey" required defaultValue="" data-testid="router-option">
            <option value="">Seçiniz</option>
            {options.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
          <span className="help-text">
            Seçiminize göre doğru hizmetin talep formuna yönlendirilirsiniz.
          </span>
        </label>
      </section>

      <div className="step-foot">
        <span className="muted" style={{ fontSize: 12 }}>
          * zorunlu alanlar
        </span>
        <button className="btn btn-primary" type="submit">
          Devam et
          <IconArrowRight />
        </button>
      </div>
    </form>
  );
}
