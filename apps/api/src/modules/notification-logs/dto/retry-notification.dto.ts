import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  Validate,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { detectContactDetails } from '../../../common/contact-detection';

export const RETRY_REASON_MIN_LENGTH = 10;
export const RETRY_REASON_MAX_LENGTH = 500;

/**
 * Refuses a reason that carries a way to reach somebody — an address, a phone
 * number, a link. The reason is stored append-only and shown to every holder
 * of NOTIFICATION_LOGS_READ; the notification it is about deliberately holds
 * only a masked recipient, and the audit row must not undo that.
 */
@ValidatorConstraint({ name: 'noContactDetails', async: false })
export class NoContactDetailsConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value === 'string' && detectContactDetails(value) === null;
  }

  defaultMessage(): string {
    return 'Gerekçe e-posta adresi, telefon numarası veya bağlantı içeremez.';
  }
}

/**
 * The reason's length in characters as PostgreSQL counts them (code points),
 * so the API's 400 and the audit table's CHECK agree — `@Length` counts UTF-16
 * units, and a reason of emoji would pass one and fail the other.
 */
@ValidatorConstraint({ name: 'reasonLength', async: false })
export class ReasonLengthConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const length = Array.from(value).length;
    return length >= RETRY_REASON_MIN_LENGTH && length <= RETRY_REASON_MAX_LENGTH;
  }

  defaultMessage(): string {
    return `Gerekçe ${RETRY_REASON_MIN_LENGTH} ile ${RETRY_REASON_MAX_LENGTH} karakter arasında olmalı.`;
  }
}

/**
 * G11-A (K1). The one input a retry takes besides the row id: why the operator
 * is re-sending it. No recipient, no template and no body — everything the
 * message says is still rebuilt on the server.
 */
export class RetryNotificationDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Validate(ReasonLengthConstraint)
  @Validate(NoContactDetailsConstraint)
  reason!: string;

  /**
   * The operator saw that this row's first attempt may already have been
   * delivered, and confirmed. Required for an uncertain row: the API decides
   * the row's class itself, so a row that became uncertain after the screen
   * was drawn is refused rather than re-sent unconfirmed.
   */
  @IsOptional()
  @IsBoolean()
  acknowledgeUncertain?: boolean;
}
