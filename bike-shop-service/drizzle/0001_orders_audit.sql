CREATE TABLE "order_items_audit" (
	"audit_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"op" varchar(1) NOT NULL,
	"old_row" jsonb,
	"new_row" jsonb,
	"changed_columns" jsonb,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders_audit" (
	"audit_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"op" varchar(1) NOT NULL,
	"old_row" jsonb,
	"new_row" jsonb,
	"changed_columns" jsonb,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "updated_by" varchar(64);
--> statement-breakpoint
CREATE INDEX ASYNC "order_items_audit_order_id_idx" ON "order_items_audit"("order_id");
--> statement-breakpoint
CREATE INDEX ASYNC "orders_audit_order_id_idx" ON "orders_audit"("order_id");
--> statement-breakpoint
-- everything below this line is hand written. drizzle-kit has no construct for a function
-- or a trigger, so it can't generate them and won't see them in a later diff.
--
-- @aws/dsql-lint 0.2.22 predates the 18 december 2026 trigger launch and still reports
-- "CREATE TRIGGER is not supported in DSQL" and "CREATE FUNCTION (LANGUAGE plpgsql) is not
-- supported", so `npm run db:generate` exits 1 on this file. It leaves the sql untouched:
-- read the two errors, check them against the triggers page, and carry on.
--
-- the function is shared by the three triggers on orders and branches on TG_OP. it never
-- touches NEW on a delete or OLD on an insert: in pl/pgsql the unused record is not
-- assigned, and reading a field of it raises. working from to_jsonb() documents sidesteps
-- that, and is what gives us the before image in the first place.
CREATE FUNCTION fn_orders_audit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_changed jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    v_old := to_jsonb(OLD);
  END IF;

  IF TG_OP <> 'DELETE' THEN
    v_new := to_jsonb(NEW);
  END IF;

  -- only an update has two sides to compare. ARRAY(...) is a query runtime array feeding
  -- to_jsonb, which aurora dsql allows; a text[] column would not be
  IF TG_OP = 'UPDATE' THEN
    v_changed := to_jsonb(ARRAY(
      SELECT n.key
      FROM jsonb_each(v_new) AS n
      LEFT JOIN jsonb_each(v_old) AS o ON o.key = n.key
      WHERE n.value IS DISTINCT FROM o.value
      ORDER BY n.key
    ));
  END IF;

  INSERT INTO orders_audit (order_id, op, old_row, new_row, changed_columns)
  VALUES (
    (COALESCE(v_new, v_old) ->> 'id')::uuid,
    -- the same op codes a cdc record uses, so an audit row reads like a cdc record which
    -- does have a before image
    CASE TG_OP WHEN 'INSERT' THEN 'c' WHEN 'UPDATE' THEN 'u' ELSE 'd' END,
    v_old,
    v_new,
    v_changed
  );

  -- an after row trigger's return value is ignored, so nothing here depends on OLD or NEW
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- the same shape for order_items, writing order_id as well as the item id so one query can
-- build a single timeline across both audit tables
CREATE FUNCTION fn_order_items_audit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_changed jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    v_old := to_jsonb(OLD);
  END IF;

  IF TG_OP <> 'DELETE' THEN
    v_new := to_jsonb(NEW);
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_changed := to_jsonb(ARRAY(
      SELECT n.key
      FROM jsonb_each(v_new) AS n
      LEFT JOIN jsonb_each(v_old) AS o ON o.key = n.key
      WHERE n.value IS DISTINCT FROM o.value
      ORDER BY n.key
    ));
  END IF;

  INSERT INTO order_items_audit (order_id, order_item_id, op, old_row, new_row, changed_columns)
  VALUES (
    (COALESCE(v_new, v_old) ->> 'order_id')::uuid,
    (COALESCE(v_new, v_old) ->> 'id')::uuid,
    CASE TG_OP WHEN 'INSERT' THEN 'c' WHEN 'UPDATE' THEN 'u' ELSE 'd' END,
    v_old,
    v_new,
    v_changed
  );

  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- one trigger per event rather than one AFTER INSERT OR UPDATE OR DELETE trigger: an
-- insert trigger's WHEN condition can't refer to OLD, so the "did anything change" guard
-- can only go on the update
CREATE TRIGGER orders_audit_insert_trg
AFTER INSERT ON orders
FOR EACH ROW
EXECUTE FUNCTION fn_orders_audit();
--> statement-breakpoint
CREATE TRIGGER orders_audit_update_trg
AFTER UPDATE ON orders
FOR EACH ROW
WHEN (OLD.* IS DISTINCT FROM NEW.*)
EXECUTE FUNCTION fn_orders_audit();
--> statement-breakpoint
-- aurora dsql has no TRUNCATE, so a delete trigger is the only way to catch a row going
CREATE TRIGGER orders_audit_delete_trg
AFTER DELETE ON orders
FOR EACH ROW
EXECUTE FUNCTION fn_orders_audit();
--> statement-breakpoint
CREATE TRIGGER order_items_audit_insert_trg
AFTER INSERT ON order_items
FOR EACH ROW
EXECUTE FUNCTION fn_order_items_audit();
--> statement-breakpoint
CREATE TRIGGER order_items_audit_update_trg
AFTER UPDATE ON order_items
FOR EACH ROW
WHEN (OLD.* IS DISTINCT FROM NEW.*)
EXECUTE FUNCTION fn_order_items_audit();
--> statement-breakpoint
CREATE TRIGGER order_items_audit_delete_trg
AFTER DELETE ON order_items
FOR EACH ROW
EXECUTE FUNCTION fn_order_items_audit();
