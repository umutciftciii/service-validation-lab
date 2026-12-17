import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { IsKnownTurkishLocation } from '../../locations/turkish-location.validator';

/**
 * A-07 — the business details staff may correct on a provider's behalf.
 *
 * Not the profile form: services are bound one by one on their own route, the
 * registration has its own history, and service areas stay the provider's.
 * None of them can be lost by correcting a phone number here.
 */
export class UpdateProviderDetailsDto {
  @IsString()
  @IsNotEmpty({ message: 'İşletme adını girin.' })
  @MaxLength(200, { message: 'İşletme adı en fazla 200 karakter olabilir.' })
  businessName!: string;

  @IsString()
  @IsNotEmpty({ message: 'Yetkili adını girin.' })
  @MaxLength(200, { message: 'Yetkili adı en fazla 200 karakter olabilir.' })
  contactName!: string;

  @IsString()
  @IsNotEmpty({ message: 'Telefon numarasını girin.' })
  phone!: string;

  @IsOptional()
  @IsString()
  @MaxLength(320, { message: 'E-posta adresi en fazla 320 karakter olabilir.' })
  email?: string | null;

  @IsString()
  @IsNotEmpty({ message: 'İl seçin.' })
  @IsKnownTurkishLocation()
  city!: string;

  @IsString()
  @IsNotEmpty({ message: 'İlçe seçin.' })
  district!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: 'Adres notu en fazla 1000 karakter olabilir.' })
  addressNote?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000, { message: 'Tanıtım metni en fazla 5000 karakter olabilir.' })
  description?: string | null;
}
