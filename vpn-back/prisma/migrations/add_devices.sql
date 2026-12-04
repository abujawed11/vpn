-- Phase 1: devices (several peers per user per region) + server key version
-- See VPN_ADMIN_AND_AJBROWSER_PLAN.md, Phase 1.
--
-- Run this ONCE on the production database BEFORE deploying the new backend image:
--   docker exec -i vpn-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" vpn_db' < vpn-back/prisma/migrations/add_devices.sql
--
-- Why manual: `prisma db push` (run by docker-entrypoint.sh) would drop the old unique index first, which MySQL refuses
-- while the user foreign key still depends on it, and it stops on the "unique constraint will be added" warning.
-- The order below keeps an index on userId at every step. Index names match Prisma's, so `db push` then finds the
-- schema already in sync.

-- 1) New columns. Existing rows become device "Default", made with server key version 1.
ALTER TABLE `vpn_configs`
    ADD COLUMN `deviceName` VARCHAR(50) NOT NULL DEFAULT 'Default',
    ADD COLUMN `clientType` VARCHAR(20) NOT NULL DEFAULT 'wireguard-app',
    ADD COLUMN `serverKeyVersion` INTEGER NOT NULL DEFAULT 1;

ALTER TABLE `regions`
    ADD COLUMN `keyVersion` INTEGER NOT NULL DEFAULT 1;

-- 2) Index for the user foreign key, so the old unique index can be dropped.
CREATE INDEX `vpn_configs_userId_idx` ON `vpn_configs`(`userId`);

-- 3) New unique key: one config per user + region + device.
CREATE UNIQUE INDEX `vpn_configs_userId_regionId_deviceName_key` ON `vpn_configs`(`userId`, `regionId`, `deviceName`);

-- 4) Old unique key (one config per user + region).
DROP INDEX `vpn_configs_userId_regionId_key` ON `vpn_configs`;
