import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminPermission, UserRole } from '@prisma/client';
import { AdminAccessGuard } from '../auth/admin-access.guard';
import { AuthGuard } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/auth.decorators';
import { PermissionsGuard } from '../auth/permissions.guard';
import { RequiresPermission } from '../auth/permissions.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuditPageQueryDto } from '../../common/admin-audit';
import { CreateUserDto } from './dto/create-user.dto';
import { ListUsersDto } from './dto/list-users.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';
import { UsersService } from './users.service';
import { StaffAuthenticatorService } from '../auth/staff-authenticator.service';

@Controller('users')
export class UsersController {
  constructor(
    @Inject(UsersService) private readonly usersService: UsersService,
    @Inject(StaffAuthenticatorService) private readonly authenticators: StaffAuthenticatorService,
  ) {}

  @Get()
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.ADMIN_USERS_READ)
  list(@Query() query: ListUsersDto) {
    return this.usersService.list(query);
  }

  @Post()
  @UseGuards(AuthGuard, RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  create(@Body() dto: CreateUserDto, @CurrentUser() actor: AuthUser) {
    return this.usersService.create(dto, actor);
  }

  @Get(':id')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.ADMIN_USERS_READ)
  detail(@Param('id') id: string) {
    return this.usersService.detail(id);
  }

  /** ADMIN-ACTION-AUDIT-001: who switched this staff account on or off, and when. */
  @Get(':id/status-history')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.ADMIN_USERS_READ)
  statusHistory(@Param('id') id: string, @Query() query: AuditPageQueryDto, @CurrentUser() viewer: AuthUser) {
    return this.usersService.statusHistory(id, query, viewer);
  }

  @Patch(':id/status')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.ADMIN_USERS_STATUS)
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateUserStatusDto,
    @CurrentUser() actor: AuthUser,
  ) {
    return this.usersService.updateStatus(id, dto, actor);
  }

  @Post(':id/invite-link')
  @UseGuards(AuthGuard, RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  createInviteLink(@Param('id') id: string, @CurrentUser() actor: AuthUser) {
    return this.usersService.createInviteLink(id, actor);
  }

  /** ADMIN-MFA-001: for a colleague who lost the phone and the recovery codes. */
  @Post(':id/authenticator/reset')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard, RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async resetAuthenticator(@Param('id') id: string, @CurrentUser() actor: AuthUser) {
    await this.authenticators.resetFor(id, actor.id);
    return { ok: true };
  }
}
