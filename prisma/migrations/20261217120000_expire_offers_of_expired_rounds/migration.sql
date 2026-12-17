-- H-02: offers left open on a round that had already expired.
--
-- The expiry job closed the round and its request but not the offers, so they
-- kept counting as open. From this release the job closes them itself; this
-- closes the ones it left behind, by the same rule: undecided offers of an
-- EXPIRED round. Only the status moves. viewedAt, the refund schedule and
-- every credit column stay as they are, so the unviewed-offer refund pays or
-- does not pay exactly what it would have.
UPDATE "Offer" o
SET "status" = 'EXPIRED', "updatedAt" = CURRENT_TIMESTAMP
FROM "ServiceRequestMatchRound" r
WHERE r."id" = o."matchRoundId"
  AND r."status" = 'EXPIRED'
  AND o."status" IN ('SUBMITTED', 'VIEWED', 'SHORTLISTED');
