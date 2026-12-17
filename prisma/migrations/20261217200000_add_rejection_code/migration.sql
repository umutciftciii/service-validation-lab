-- D3: the standard reason an operator picks from a closed list, the only part
-- of a rejection the customer or the provider is shown. The free text beside
-- it (`rejectionReason`, `moderationNote`) stays with the operators.
--
-- NULL on every row rejected before this migration: those screens say that the
-- application or request was not accepted, without naming a reason.
ALTER TABLE "ProviderProfile" ADD COLUMN "rejectionCode" TEXT;
ALTER TABLE "ProviderStatusChange" ADD COLUMN "rejectionCode" TEXT;
ALTER TABLE "ServiceRequest" ADD COLUMN "rejectionCode" TEXT;
