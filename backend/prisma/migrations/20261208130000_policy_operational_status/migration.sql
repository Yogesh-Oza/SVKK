-- Policy operational status (separate from computed renewal status).

ALTER TABLE `policy`
  ADD COLUMN `operationalStatus` ENUM('RENEWED', 'ACTIVE', 'DEACTIVE', 'DISCONTINUED') NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN `operationalStatusSource` ENUM('AUTO', 'MANUAL', 'DISHONOUR') NOT NULL DEFAULT 'AUTO',
  ADD COLUMN `statusRemark` TEXT NULL;

CREATE INDEX `policy_operationalStatus_deletedAt_idx` ON `policy`(`operationalStatus`, `deletedAt`);

-- Backfill: mark RENEWED when a newer policy exists for the same insured party
-- (higher period year start, or same year with later createdAt/id).
UPDATE `policy` p
INNER JOIN (
  SELECT
    older.id AS olderId
  FROM `policy` older
  INNER JOIN `policy` newer
    ON newer.`insuredPartyId` = older.`insuredPartyId`
    AND newer.`deletedAt` IS NULL
    AND newer.`id` <> older.`id`
    AND (
      CAST(LEFT(COALESCE(newer.`periodYearText`, '0'), 4) AS UNSIGNED)
        > CAST(LEFT(COALESCE(older.`periodYearText`, '0'), 4) AS UNSIGNED)
      OR (
        CAST(LEFT(COALESCE(newer.`periodYearText`, '0'), 4) AS UNSIGNED)
          = CAST(LEFT(COALESCE(older.`periodYearText`, '0'), 4) AS UNSIGNED)
        AND (
          COALESCE(newer.`periodYearText`, '') > COALESCE(older.`periodYearText`, '')
          OR (
            COALESCE(newer.`periodYearText`, '') = COALESCE(older.`periodYearText`, '')
            AND (
              newer.`createdAt` > older.`createdAt`
              OR (newer.`createdAt` = older.`createdAt` AND newer.`id` > older.`id`)
            )
          )
        )
      )
    )
  WHERE older.`deletedAt` IS NULL
  GROUP BY older.id
) ranked ON ranked.olderId = p.id
SET
  p.`operationalStatus` = 'RENEWED',
  p.`operationalStatusSource` = 'AUTO';

-- One-shot: discontinue when the latest payment (by txn date / createdAt) is dishonoured/failed.
UPDATE `policy` p
INNER JOIN (
  SELECT
    py.`policyId` AS policyId,
    pay.`id` AS paymentId,
    pay.`status` AS paymentStatus,
    ch.`status` AS chequeStatus,
    ROW_NUMBER() OVER (
      PARTITION BY py.`policyId`
      ORDER BY
        CASE WHEN pay.`transactionDate` IS NULL THEN 1 ELSE 0 END ASC,
        pay.`transactionDate` DESC,
        pay.`createdAt` DESC,
        pay.`id` DESC
    ) AS rn
  FROM `payment` pay
  INNER JOIN `policyYear` py ON py.`id` = pay.`policyYearId` AND py.`deletedAt` IS NULL
  LEFT JOIN `cheque` ch ON ch.`id` = pay.`chequeId`
  WHERE pay.`deletedAt` IS NULL
) latest ON latest.policyId = p.id AND latest.rn = 1
SET
  p.`operationalStatus` = 'DISCONTINUED',
  p.`operationalStatusSource` = 'DISHONOUR'
WHERE p.`deletedAt` IS NULL
  AND (
    latest.chequeStatus = 'DISHONOURED'
    OR latest.paymentStatus = 'FAILED'
  );

-- Seed status permissions
INSERT INTO `permission` (`id`, `key`, `label`, `group`, `groupOrder`, `description`, `isScope`, `sortOrder`)
VALUES
  (
    'perm_catalog_policy_status_deactivate',
    'policy:status:deactivate',
    'Set policy status to Deactive',
    'Policies',
    20,
    'Allow setting or clearing Deactive operational status on policies.',
    false,
    9
  ),
  (
    'perm_catalog_policy_status_discontinue',
    'policy:status:discontinue',
    'Set policy status to Discontinued',
    'Policies',
    20,
    'Allow setting or clearing Discontinued operational status on policies (manual). Dishonoured cheques still auto-discontinue.',
    false,
    10
  )
ON DUPLICATE KEY UPDATE
  `label` = VALUES(`label`),
  `group` = VALUES(`group`),
  `groupOrder` = VALUES(`groupOrder`),
  `description` = VALUES(`description`),
  `sortOrder` = VALUES(`sortOrder`);

INSERT INTO `rolepermission` (`id`, `roleId`, `permissionId`, `effect`)
SELECT CONCAT('rp_admin_', REPLACE(p.`key`, ':', '_')), r.id, p.id, 'ALLOW'
FROM `rbacrole` r
INNER JOIN `permission` p ON p.`key` IN (
  'policy:status:deactivate',
  'policy:status:discontinue'
)
WHERE r.slug = 'admin'
ON DUPLICATE KEY UPDATE `effect` = VALUES(`effect`);

UPDATE `rbacrole`
SET `permVersion` = `permVersion` + 1
WHERE `slug` IN ('admin');
