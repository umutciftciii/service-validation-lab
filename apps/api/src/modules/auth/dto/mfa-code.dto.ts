import { IsString, MaxLength, MinLength } from 'class-validator';

export class MfaCodeDto {
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  code!: string;
}
