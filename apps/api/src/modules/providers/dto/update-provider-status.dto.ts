import { ProviderStatus } from '@prisma/client';
import { IsEnum, IsIn, IsOptional, IsString } from 'class-validator';
import { rejectionCodes } from '../../../common/rejection-reasons';

export class UpdateProviderStatusDto {
  @IsEnum(ProviderStatus)
  status!: ProviderStatus;

  /** The operator's internal note for this move. Never carried over from the last one. */
  @IsOptional()
  @IsString()
  moderationNote?: string | null;

  /** Required when `status` is REJECTED: the standard reason the applicant is shown (D3). */
  @IsOptional()
  @IsIn(rejectionCodes('provider'))
  rejectionCode?: string | null;

  /** The operator's own wording; the standard label when absent. Operator-only (PROVIDER-STATUS-001). */
  @IsOptional()
  @IsString()
  rejectionReason?: string | null;

  /** Required when `status` is SUSPENDED. Operator-only (PROVIDER-STATUS-001). */
  @IsOptional()
  @IsString()
  suspensionReason?: string | null;
}
