'use client';

import { useRef } from 'react';
import { useFormStatus } from 'react-dom';
import { completeRequestAction } from './actions';

/**
 * "Hizmet tamamlandı" with the step in between (M-06): completing is final, so
 * nothing is posted until the customer confirms. The same native `<dialog>` as
 * the cancel beside it.
 */
export function CompleteRequestDialog({
  requestId,
  reviewsEnabled,
}: {
  requestId: string;
  reviewsEnabled: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  return (
    <>
      <button
        type="button"
        className="cdash-btn cdash-btn-primary"
        onClick={() => dialog.current?.showModal()}
        data-testid="customer-complete-request"
      >
        Hizmet tamamlandı
      </button>

      <dialog
        ref={dialog}
        className="report-dialog"
        aria-labelledby="customer-complete-title"
        data-testid="customer-complete-dialog"
      >
        <form action={completeRequestAction} className="customer-cancel-form">
          <input type="hidden" name="requestId" value={requestId} />
          <h2 id="customer-complete-title">Hizmet tamamlandı mı?</h2>
          <p>
            Onayladığınızda talebiniz tamamlandı olarak kapanır ve hizmet verene bildirilir. Bu işlem geri alınamaz;
            hizmet henüz bitmediyse ya da bir sorun yaşıyorsanız onaylamayın.
          </p>
          {reviewsEnabled ? <p>Ardından hizmet vereni değerlendirebilirsiniz.</p> : null}
          <div className="report-dialog-actions">
            <button type="button" className="cdash-btn cdash-btn-secondary" onClick={() => dialog.current?.close()}>
              Vazgeç
            </button>
            <ConfirmButton />
          </div>
        </form>
      </dialog>
    </>
  );
}

function ConfirmButton() {
  const { pending } = useFormStatus();
  return (
    <button
      className="cdash-btn cdash-btn-primary"
      type="submit"
      disabled={pending}
      data-testid="customer-complete-confirm"
    >
      Evet, tamamlandı
    </button>
  );
}
