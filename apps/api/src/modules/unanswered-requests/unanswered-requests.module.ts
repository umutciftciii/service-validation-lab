import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { AdminUnansweredRequestsController } from './unanswered-requests.controller';
import { UnansweredRequestsService } from './unanswered-requests.service';

/**
 * G-10 PR-B: the admin unanswered-requests queue and the request's reach
 * panel. Reads only; the dashboard imports the service for its two counts.
 */
@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [AdminUnansweredRequestsController],
  providers: [UnansweredRequestsService],
  exports: [UnansweredRequestsService],
})
export class UnansweredRequestsModule {}
