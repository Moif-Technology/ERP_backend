-- Station stock allocation: how much of a product each POS station may still sell.
-- Branch stock (core.product_inventory) stays the single source of truth; this is a
-- selling limit on top of it. No row for (station, product) = no limit.
-- remaining_qty goes down on sale, up on return / void; admin re-allocates manually.
-- It may go negative when a supervisor overrides the limit.
-- Re-runnable.
BEGIN;

CREATE TABLE IF NOT EXISTS ops.station_stock_allocation (
    id            BIGSERIAL PRIMARY KEY,
    company_id    BIGINT NOT NULL,
    branch_id     BIGINT NOT NULL,
    station_id    BIGINT NOT NULL,
    product_id    BIGINT NOT NULL,
    remaining_qty NUMERIC(18,3) NOT NULL DEFAULT 0,
    modified_at   TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    modified_by   VARCHAR(50),
    CONSTRAINT uq_station_stock_allocation UNIQUE (company_id, station_id, product_id)
);

-- Who set what, when (admin allocations and supervisor overrides).
CREATE TABLE IF NOT EXISTS ops.station_stock_allocation_log (
    id          BIGSERIAL PRIMARY KEY,
    company_id  BIGINT NOT NULL,
    station_id  BIGINT NOT NULL,
    product_id  BIGINT NOT NULL,
    action      VARCHAR(20) NOT NULL,          -- SET | OVERRIDE | OFFLINE
    old_qty     NUMERIC(18,3),
    new_qty     NUMERIC(18,3),
    sales_id    BIGINT,
    created_at  TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by  VARCHAR(50)
);
CREATE INDEX IF NOT EXISTS ix_station_alloc_log_product
    ON ops.station_stock_allocation_log (company_id, product_id, created_at DESC);

-- Cashier asks backoffice for more qty when a station hits its limit.
CREATE TABLE IF NOT EXISTS ops.station_stock_request (
    id            BIGSERIAL PRIMARY KEY,
    company_id    BIGINT NOT NULL,
    branch_id     BIGINT NOT NULL,
    station_id    BIGINT NOT NULL,
    product_id    BIGINT NOT NULL,
    requested_qty NUMERIC(18,3) NOT NULL DEFAULT 0,
    status        VARCHAR(20) NOT NULL DEFAULT 'PENDING',  -- PENDING | DONE | DISMISSED
    requested_by  VARCHAR(50),
    created_at    TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_by   VARCHAR(50),
    resolved_at   TIMESTAMP WITHOUT TIME ZONE,
    CONSTRAINT ck_station_stock_request_status CHECK (status IN ('PENDING','DONE','DISMISSED'))
);
CREATE INDEX IF NOT EXISTS ix_station_stock_request_pending
    ON ops.station_stock_request (company_id, status, created_at DESC);

COMMIT;
