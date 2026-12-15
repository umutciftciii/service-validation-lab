import { IsEmail, MaxLength } from 'class-validator';

export class RequestActivationResendDto {
  @IsEmail()
  @MaxLength(254)
  email!: string;
}
