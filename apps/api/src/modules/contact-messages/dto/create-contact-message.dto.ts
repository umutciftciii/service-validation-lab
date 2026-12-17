import { ContactMessageTopic } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsEnum, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { EMAIL_ADDRESS_PATTERN } from '../../company-settings/company-settings.rules';
import { cleanMultiline, cleanSingleLine } from '../../support-tickets/support-ticket.text';
import {
  CONTACT_MESSAGE_BODY_MAX_LENGTH,
  CONTACT_MESSAGE_BODY_MIN_LENGTH,
  CONTACT_MESSAGE_NAME_MAX_LENGTH,
} from '../contact-messages.config';

const clean = (fn: (value: string) => string) =>
  Transform(({ value }) => (typeof value === 'string' ? fn(value) : value));

/**
 * What a visitor types. Cleaned before it is measured, so ten spaces are not a
 * ten-character message and the stored text is exactly what an operator reads.
 */
export class CreateContactMessageDto {
  @IsEnum(ContactMessageTopic, { message: 'Bir konu seçin.' })
  topic!: ContactMessageTopic;

  @clean(cleanSingleLine)
  @IsString({ message: 'Adınızı yazın.' })
  @MinLength(2, { message: 'Adınızı yazın.' })
  @MaxLength(CONTACT_MESSAGE_NAME_MAX_LENGTH, {
    message: `Ad en fazla ${CONTACT_MESSAGE_NAME_MAX_LENGTH} karakter olabilir.`,
  })
  name!: string;

  @clean((value) => value.trim().toLowerCase())
  @IsString({ message: 'Geçerli bir e-posta adresi yazın.' })
  @MaxLength(254, { message: 'Geçerli bir e-posta adresi yazın.' })
  @Matches(EMAIL_ADDRESS_PATTERN, { message: 'Geçerli bir e-posta adresi yazın.' })
  email!: string;

  @clean(cleanMultiline)
  @IsString({ message: 'Mesajınızı yazın.' })
  @MinLength(CONTACT_MESSAGE_BODY_MIN_LENGTH, {
    message: `Mesajınızı en az ${CONTACT_MESSAGE_BODY_MIN_LENGTH} karakterle anlatın.`,
  })
  @MaxLength(CONTACT_MESSAGE_BODY_MAX_LENGTH, {
    message: `Mesaj en fazla ${CONTACT_MESSAGE_BODY_MAX_LENGTH} karakter olabilir.`,
  })
  message!: string;
}
