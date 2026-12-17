import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { ContactMessageThrottlerGuard } from './contact-message.throttler';
import { AdminContactMessagesController, ContactMessagesController } from './contact-messages.controller';
import { ContactMessagesService } from './contact-messages.service';

@Module({
  imports: [PrismaModule, AuthModule],
  controllers: [ContactMessagesController, AdminContactMessagesController],
  providers: [ContactMessagesService, ContactMessageThrottlerGuard],
})
export class ContactMessagesModule {}
