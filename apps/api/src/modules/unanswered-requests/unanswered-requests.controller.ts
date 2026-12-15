import { Controller, Get, Inject, Param, Query, UseGuards } from '@nestjs/common';
import { AdminPermission } from '@prisma/client';
import { readPageParam } from '../../common/page-param';
import { AdminAccessGuard } from '../auth/admin-access.guard';
import { CurrentUser } from '../auth/auth.decorators';
import { AuthGuard } from '../auth/auth.guard';
import type { AuthUser } from '../auth/auth.types';
import { PermissionsGuard } from '../auth/permissions.guard';
import { RequiresPermission } from '../auth/permissions.decorator';
import {
  readEnumParam,
  UNANSWERED_PAGE_MAX_SIZE,
  UNANSWERED_PRIORITY_FILTERS,
  UNANSWERED_STATES,
  UnansweredRequestsService,
} from './unanswered-requests.service';

/**
 * G-10 PR-B — read-only. No action here notifies, invites or assigns a
 * business: the operator acts through the screens that already exist.
 */
@Controller('admin/service-requests')
@UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
export class AdminUnansweredRequestsController {
  constructor(@Inject(UnansweredRequestsService) private readonly unanswered: UnansweredRequestsService) {}

  @Get('unanswered')
  @RequiresPermission(AdminPermission.REQUESTS_READ)
  queue(
    @Query('state') state?: string,
    @Query('priority') priority?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @CurrentUser() user?: AuthUser,
  ) {
    return this.unanswered.queue(
      {
        state: readEnumParam(state, 'state', UNANSWERED_STATES),
        priority: readEnumParam(priority, 'priority', UNANSWERED_PRIORITY_FILTERS),
        page: readPageParam(page, 'page', Number.MAX_SAFE_INTEGER),
        pageSize: readPageParam(pageSize, 'pageSize', UNANSWERED_PAGE_MAX_SIZE),
      },
      user ?? null,
    );
  }

  @Get(':id/reach')
  @RequiresPermission(AdminPermission.REQUESTS_READ)
  panel(@Param('id') id: string, @CurrentUser() user?: AuthUser) {
    return this.unanswered.panel(id, user ?? null);
  }
}
