import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AdminPermission, UserRole } from '@prisma/client';
import { AuditPageQueryDto } from '../../common/admin-audit';
import { WEB_SURFACE_CHANNEL } from '../../common/web-surface-channel';
import { AdminAccessGuard } from '../auth/admin-access.guard';
import { AuthGuard, OptionalAuthGuard } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { CurrentUser, Roles } from '../auth/auth.decorators';
import { PermissionsGuard } from '../auth/permissions.guard';
import { ProviderAccessGuard } from '../auth/provider-access.guard';
import { RequiresPermission, RequiresPermissionFromStaff } from '../auth/permissions.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AddProviderServiceCategoryDto } from './dto/add-provider-service-category.dto';
import { CreateProviderDto } from './dto/create-provider.dto';
import { CreateOfferDto } from './dto/create-offer.dto';
import { UpdateProviderStatusDto } from './dto/update-provider-status.dto';
import { UpdateProviderDetailsDto } from './dto/update-provider-details.dto';
import { UpdateProviderDto } from './dto/update-provider.dto';
import { ProvidersService } from './providers.service';

@Controller('providers')
export class ProvidersController {
  constructor(@Inject(ProvidersService) private readonly providersService: ProvidersService) {}

  @Post()
  @UseGuards(OptionalAuthGuard)
  createProvider(
    @Body() dto: CreateProviderDto,
    @CurrentUser() user: AuthUser | null,
    @Req() request: any,
  ) {
    // The client address is passed through only so the claim invitation this
    // may trigger can be rate limited. It is never stored. The web
    // application's apply form is this route's client: WEB, from the route
    // (CMP-006 PR-D).
    return this.providersService.createProvider(
      dto,
      user,
      {
        ipAddress: request.ip ?? null,
        userAgent: request.headers?.['user-agent'] ?? null,
      },
      WEB_SURFACE_CHANNEL,
    );
  }

  @Get()
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDERS_READ)
  listProviders(
    @Query('status') status?: string,
    @Query('city') city?: string,
    @Query('categoryId') categoryId?: string,
    @Query('ownership') ownership?: string,
    @Query('q') q?: string,
    @CurrentUser() user?: AuthUser,
  ) {
    return this.providersService.listProviders({ status, city, categoryId, ownership, q }, user ?? null);
  }

  @Get('me')
  @UseGuards(AuthGuard, RolesGuard)
  @Roles(UserRole.PROVIDER)
  getMyProvider(@CurrentUser() user: AuthUser) {
    return this.providersService.getProviderForUser(user.id);
  }

  /** H-04: sends the owner's refused application back for review. */
  @Post('me/application/resubmit')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard, RolesGuard)
  @Roles(UserRole.PROVIDER)
  resubmitMyApplication(@CurrentUser() user: AuthUser) {
    return this.providersService.resubmitApplication(user.id);
  }

  @Get('me/dashboard')
  @UseGuards(AuthGuard, RolesGuard)
  @Roles(UserRole.PROVIDER)
  getMyProviderDashboard(@CurrentUser() user: AuthUser) {
    return this.providersService.getProviderDashboardForUser(user.id);
  }

  @Get(':providerId/requests')
  @UseGuards(AuthGuard, ProviderAccessGuard)
  listMatchingRequests(
    @Param('providerId') providerId: string,
    @Query('categoryId') categoryId?: string,
    @Query('city') city?: string,
    @Query('district') district?: string,
    @Query('minQualityScore') minQualityScore?: string,
    @Query('qualityLabel') qualityLabel?: string,
    @Query('minQualityLabel') minQualityLabel?: string,
    @Query('urgency') urgency?: string,
  ) {
    return this.providersService.listMatchingRequests(providerId, {
      categoryId,
      city,
      district,
      minQualityScore,
      qualityLabel,
      minQualityLabel,
      urgency,
    });
  }

  @Get(':providerId/requests/:requestId')
  @UseGuards(AuthGuard, ProviderAccessGuard)
  getMatchingRequest(@Param('providerId') providerId: string, @Param('requestId') requestId: string) {
    return this.providersService.getMatchingRequest(providerId, requestId);
  }

  /** CAMPAIGN-ENTITLEMENT-001: the effective cost of the next offer, read-only. */
  @Get(':providerId/requests/:requestId/offer-cost')
  @UseGuards(AuthGuard, ProviderAccessGuard)
  previewOfferCost(@Param('providerId') providerId: string, @Param('requestId') requestId: string) {
    return this.providersService.previewOfferCost(providerId, requestId);
  }

  @Post(':providerId/requests/:requestId/offers')
  @UseGuards(AuthGuard, ProviderAccessGuard)
  createOffer(
    @Param('providerId') providerId: string,
    @Param('requestId') requestId: string,
    @Body() dto: CreateOfferDto,
  ) {
    return this.providersService.createOffer(providerId, requestId, dto);
  }

  @Get(':providerId/offers')
  @UseGuards(AuthGuard, ProviderAccessGuard)
  listProviderOffers(@Param('providerId') providerId: string) {
    return this.providersService.listProviderOffers(providerId);
  }

  @Get(':providerId/offers/:offerId')
  @UseGuards(AuthGuard, ProviderAccessGuard)
  getProviderOffer(@Param('providerId') providerId: string, @Param('offerId') offerId: string) {
    return this.providersService.getProviderOffer(providerId, offerId);
  }

  /**
   * Guarded by the same ProviderAccessGuard as every other provider-scoped
   * route, so it grants nothing this provider did not already have: a customer
   * or an unrelated provider is refused before the service runs, and the service
   * still checks the offer belongs to this provider. No admin-only branch is
   * added here — the admin keeps its own offer operations under /offers.
   */
  @Post(':providerId/offers/:offerId/withdraw')
  @UseGuards(AuthGuard, ProviderAccessGuard)
  withdrawProviderOffer(
    @Param('providerId') providerId: string,
    @Param('offerId') offerId: string,
  ) {
    return this.providersService.withdrawProviderOffer(providerId, offerId);
  }

  /**
   * ADMIN-ACTION-AUDIT-001: the provider's admin status transitions. Same
   * permission as the detail, which already shows the current note and
   * rejection reason these rows carry.
   */
  @Get(':providerId/status-history')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDERS_READ_DETAIL)
  getProviderStatusHistory(
    @Param('providerId') providerId: string,
    @Query() query: AuditPageQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.providersService.getProviderStatusHistory(providerId, query, user);
  }

  /** A-02/A-07: staff changes to the provider's details and services. */
  @Get(':providerId/change-history')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDERS_READ_DETAIL)
  getProviderChangeHistory(
    @Param('providerId') providerId: string,
    @Query() query: AuditPageQueryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.providersService.getProviderChangeHistory(providerId, query, user);
  }

  /** A-07: staff correct a business's details; services and areas are untouched. */
  @Patch(':providerId/details')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDERS_WRITE)
  updateProviderDetails(
    @Param('providerId') providerId: string,
    @Body() dto: UpdateProviderDetailsDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.providersService.updateProviderDetails(providerId, dto, user);
  }

  @Get(':providerId/admin-detail')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDERS_READ_DETAIL)
  getAdminProviderDetail(@Param('providerId') providerId: string, @CurrentUser() user: AuthUser) {
    return this.providersService.getAdminProviderDetail(providerId, user);
  }

  /**
   * The operator's view of a provider's service list, drafts included.
   *
   * PROVIDERS_READ, and restricted for the same reason `includeInactive` is: a DRAFT
   * category's name and slug are the unreleased catalogue, and this is the one
   * response body where a provider's bindings to one are visible at all. Every
   * other read of the same provider narrows them away.
   */
  @Get(':providerId/service-categories')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDERS_READ)
  listProviderServiceCategories(@Param('providerId') providerId: string) {
    return this.providersService.getAdminServiceCategories(providerId);
  }

  /**
   * Binds this provider to a category.
   *
   * Deliberately its own endpoint rather than a widening of `PATCH /providers/:id`:
   * that route is the profile form, it is reachable by the provider themselves,
   * and it replaces the whole list. Adding a draft to *it* would have made the
   * privilege a property of a payload field on a route a provider can call. One
   * binding, one route, one role.
   */
  @Post(':providerId/service-categories')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDER_CATEGORIES_WRITE)
  addProviderServiceCategory(
    @Param('providerId') providerId: string,
    @Body() dto: AddProviderServiceCategoryDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.providersService.addServiceCategory(providerId, dto, user);
  }

  @Delete(':providerId/service-categories/:categoryId')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDER_CATEGORIES_WRITE)
  removeProviderServiceCategory(
    @Param('providerId') providerId: string,
    @Param('categoryId') categoryId: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.providersService.removeServiceCategory(providerId, categoryId, user);
  }

  /**
   * Re-sends the claim invitation for an application nobody owns yet.
   *
   * PROVIDER_CLAIM_INVITE_ISSUE — its own permission because it mints a token
   * that takes ownership of a profile — and deliberately the only way to ask
   * for another link:
   * a public "resend to this address" endpoint would answer whether an address
   * has an application behind it, which is exactly the enumeration this feature
   * must not offer. The response carries a status and an expiry — never the
   * token, the URL or the address.
   */
  @Post(':providerId/claim-invitations')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDER_CLAIM_INVITE_ISSUE)
  resendClaimInvitation(
    @Param('providerId') providerId: string,
    @CurrentUser() actor: AuthUser,
    @Req() request: any,
  ) {
    return this.providersService.resendClaimInvitation(providerId, actor, {
      ipAddress: request.ip ?? null,
      userAgent: request.headers?.['user-agent'] ?? null,
    });
  }

  @Get(':id')
  @UseGuards(OptionalAuthGuard)
  getProvider(@Param('id') id: string, @CurrentUser() user: AuthUser | null) {
    return this.providersService.getProviderForViewer(id, user);
  }

  /**
   * Two callers, one handler: the provider who owns this profile, and an
   * operator correcting it.
   *
   * The permission is asked of the operator only (RG-7 §12.3). The service's
   * own `ensureProviderUpdateAccess` is untouched and still decides everything
   * it decided before — who owns the profile, whether a customer is refused,
   * whether an unowned application may be pointed at another address. This
   * guard is a gate in front of it, not a replacement for it: before PR-0 an
   * operator's authority here was readable only inside the service, which is
   * exactly the kind of permission the panel could not show.
   */
  @Patch(':id')
  @UseGuards(AuthGuard, PermissionsGuard)
  @RequiresPermissionFromStaff(AdminPermission.PROVIDERS_WRITE)
  updateProvider(@Param('id') id: string, @Body() dto: UpdateProviderDto, @CurrentUser() user: AuthUser | null) {
    return this.providersService.updateProvider(id, dto, user);
  }

  @Patch(':id/status')
  @UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
  @RequiresPermission(AdminPermission.PROVIDERS_MODERATE)
  updateProviderStatus(@Param('id') id: string, @Body() dto: UpdateProviderStatusDto, @CurrentUser() user: AuthUser) {
    return this.providersService.updateProviderStatus(id, dto, user);
  }
}
