'use client';

import { useState } from 'react';
import { rejectionReasonOptions } from '../lib/rejection-reasons';

/**
 * The standard reason of a refusal (D3). Nothing is preselected: the operator
 * chooses what the person refused will read, and sees those words before
 * saving. What they want to tell colleagues goes into the moderation note.
 */
export function RejectionReasonField({
  subject,
  id,
  className,
  disabled,
}: {
  subject: 'provider' | 'request';
  id: string;
  className: string;
  disabled?: boolean;
}) {
  const options = rejectionReasonOptions(subject);
  const [code, setCode] = useState('');
  const chosen = options.find((option) => option.code === code);
  const reader = subject === 'provider' ? 'Hizmet veren' : 'Müşteri';

  return (
    <label className={className} htmlFor={id}>
      <span>
        Ret gerekçesi <span className="badge badge-warn">Zorunlu</span>
      </span>
      <select
        id={id}
        name="rejectionCode"
        required
        disabled={disabled}
        value={code}
        onChange={(event) => setCode(event.target.value)}
        aria-describedby={`${id}-hint`}
      >
        <option value="">Gerekçe seçin</option>
        {options.map((option) => (
          <option key={option.code} value={option.code}>
            {option.label}
          </option>
        ))}
      </select>
      <small className="muted" id={`${id}-hint`}>
        {chosen
          ? `${reader} şunu görür: “${chosen.label}. ${chosen.nextStep}”`
          : `${reader} seçtiğiniz gerekçeyi e-postada ve panelinde görür.`}
      </small>
    </label>
  );
}
