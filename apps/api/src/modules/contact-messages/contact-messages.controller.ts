import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { AdminPermission } from '@prisma/client';
import { AdminAccessGuard } from '../auth/admin-access.guard';
import { CurrentUser } from '../auth/auth.decorators';
import { AuthGuard } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { RequiresPermission } from '../auth/permissions.decorator';
import { PermissionsGuard } from '../auth/permissions.guard';
import { TurnstileAction } from '../turnstile/turnstile.decorators';
import { TurnstileGuard } from '../turnstile/turnstile.guard';
import { TURNSTILE_ACTIONS } from '../turnstile/turnstile.constants';
import { ContactMessageThrottlerGuard } from './contact-message.throttler';
import { ContactMessagesService } from './contact-messages.service';
import { ListContactMessagesDto, UpdateContactMessageStatusDto } from './dto/contact-message-admin.dto';
import { CreateContactMessageDto } from './dto/create-contact-message.dto';

/** The public form. No session is read: a signed-in caller is treated as anybody else. */
@Controller('contact-messages')
export class ContactMessagesController {
  constructor(@Inject(ContactMessagesService) private readonly messages: ContactMessagesService) {}

  @Post()
  @UseGuards(ContactMessageThrottlerGuard, TurnstileGuard)
  @TurnstileAction(TURNSTILE_ACTIONS.contactMessage)
  create(@Body() dto: CreateContactMessageDto) {
    return this.messages.create(dto);
  }
}

/** The operators' side, on the support desk's own two permissions. */
@Controller('admin/contact-messages')
@UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
export class AdminContactMessagesController {
  constructor(@Inject(ContactMessagesService) private readonly messages: ContactMessagesService) {}

  @Get()
  @RequiresPermission(AdminPermission.SUPPORT_READ)
  list(@Query() query: ListContactMessagesDto, @CurrentUser() user: AuthUser) {
    return this.messages.list(query, user);
  }

  @Post(':id/status')
  @RequiresPermission(AdminPermission.SUPPORT_WRITE)
  @HttpCode(200)
  changeStatus(
    @Param('id') id: string,
    @Body() dto: UpdateContactMessageStatusDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.messages.changeStatus(id, dto.status, user);
  }
}
