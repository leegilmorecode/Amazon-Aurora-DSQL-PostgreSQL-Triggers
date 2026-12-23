# Amazon Aurora DSQL PostgreSQL Triggers

In this article, we will cover how to build an order audit trail with Amazon Aurora DSQL PostgreSQL triggers, using TypeScript, the AWS CDK and our fictitious online bike shop Gilmore Bikes, capturing the before state that a CDC stream can't give you.

![image](./docs/images/cover.png)

> This is a learning example, not production-ready. The API is publicly accessible and has no authentication; anyone with its URL can place and change orders. Deploy only in a dedicated development account, do not use sensitive data, and destroy the stacks when finished. AWS usage incurs charges.

You can find the associated article here: https://blog.serverlessadvocate.com/

This is a short follow-up to [Amazon Aurora DSQL Change Data Capture (CDC) Streams](https://github.com/leegilmorecode/Amazon-Aurora-DSQL-Change-Data-Capture-CDC-Streams), and builds on that repo. The transactional outbox, the CDC stream, the publisher and the warehouse are all unchanged. What is new is an audit trail written by database triggers, an endpoint to change an order, and an endpoint to read its history back.

### Architecture

```mermaid
flowchart LR
  customer["Customer / support<br/>(npm run send)"] -->|"POST /orders<br/>PATCH /orders/{orderId}<br/>GET /orders/{orderId}/history"| api["Amazon API Gateway<br/>REST API"]

  api --> create["Create order Lambda<br/>Drizzle ORM, role orders_app"]
  api --> update["Update order Lambda<br/>status · item quantities"]
  api --> history["Order history Lambda<br/>reads the audit tables"]

  subgraph dsql["Amazon Aurora DSQL"]
    db[("orders · order_items<br/>outbox")]
    trg{{"AFTER INSERT / UPDATE / DELETE<br/>FOR EACH ROW<br/>fn_orders_audit · fn_order_items_audit"}}
    audit[("orders_audit<br/>order_items_audit<br/>old_row · new_row · changed_columns")]
    db -->|"fires in the same transaction"| trg
    trg -->|"INSERT to_jsonb(OLD) + to_jsonb(NEW)"| audit
    db -. "every committed row" .-> cdc["CDC stream<br/>UNORDERED · JSON"]
    audit -. "streamed too,<br/>filtered out downstream" .-> cdc
  end

  create -->|"one transaction:<br/>order + items + OrderCreated event"| db
  update -->|"one transaction:<br/>status · quantities · total"| db
  history -->|"SELECT by order_id"| audit
  migrate["Migration custom resource<br/>Drizzle migrate, role admin"] -.->|"DDL · CREATE FUNCTION · CREATE TRIGGER"| db

  cdc -->|"PutRecords"| kds["Amazon Kinesis Data Streams<br/>on demand · 10 MiB records"]
  kds -->|"event filter:<br/>table = outbox, op = c"| publish["Publish events Lambda"]
  publish -->|"PutEvents"| bus["Amazon EventBridge<br/>orders bus"]
  bus -->|"rule: OrderCreated"| warehouse["Receive order Lambda"]
  warehouse -->|"conditional write"| ddb[("Amazon DynamoDB<br/>warehouse table")]
```

1. The migration custom resource applies `drizzle/0001_orders_audit.sql` as `admin`: the two audit tables, their indexes, the `updated_by` column, two PL/pgSQL trigger functions and six triggers. One statement per transaction, as Aurora DSQL requires, with the `$$ … $$` function bodies kept whole by the adapter's statement splitter.
2. A customer places an order through `POST /orders`, exactly as before: the order, its items and the `OrderCreated` outbox row are committed in **one transaction**. The `AFTER INSERT` triggers fire inside that same transaction and write an audit row per order and per item, with `old_row` null and `new_row` as `to_jsonb(NEW)`.
3. Support changes the order through `PATCH /orders/{orderId}`: a new status, new item quantities, or both. The `AFTER UPDATE` triggers fire only when something actually changed (`WHEN (OLD.* IS DISTINCT FROM NEW.*)`) and write an audit row holding **both** `to_jsonb(OLD)` and `to_jsonb(NEW)`, plus the list of columns that differ. That is the row a CDC record can never produce, because CDC records carry only the state after a change.
4. If a trigger function raises, the statement fails and the order change is rolled back with it. There is no `BEGIN…EXCEPTION…END` in Aurora DSQL PL/pgSQL to swallow it, which for an audit trail is exactly the behaviour we want: a change we failed to record shouldn't happen.
5. `GET /orders/{orderId}/history` reads both audit tables by `order_id` and returns one from/to timeline, so a frontend can show the order's changes and its items' changes together.
6. CDC still writes a record for every committed row, the audit rows included, all sharing one `source.txId`. The event source mapping still filters on `source.table = outbox` and `op = c`, so the publisher never sees them, but they are still captured and still billed.

The point is the asymmetry. An audit trail belongs in a trigger, because only the database can see the row as it was and nothing can get past it. The outbox stays in application code, because what the business *means* by an event is a contract that should be reviewable TypeScript, not `jsonb_build_object` in a migration no type checker reads.

### What changed from the CDC repo

| Change | Where |
|---|---|
| `orders_audit` and `order_items_audit`, their indexes, and `orders.updated_by` | `stateless/src/db/schema.ts`, generated into `drizzle/0001_orders_audit.sql` |
| Two trigger functions and six triggers, hand written | appended to `drizzle/0001_orders_audit.sql` |
| `PATCH /orders/{orderId}` and `GET /orders/{orderId}/history` | `stateless/src/adapters/primary/update-order`, `.../get-order-history` |
| The timeline builder, which is the only part testable without a cluster | `stateless/src/domain/order-history` |
| `UPDATE` on `orders` and `order_items`, `SELECT`/`INSERT` on the audit tables, and each new function's IAM role mapped to `orders_app` | `stateless/src/use-cases/migrate-database` |
| Two Lambda functions and two API routes | `stateless/stateless.ts` |

Nothing in the CDK changed for the triggers themselves. Triggers are SQL, not infrastructure: there is no CDK construct, no CloudFormation resource and no IAM action for them, and there doesn't need to be.

### What gets deployed

Everything the CDC repo deployed, plus:

- Two **audit tables** (`orders_audit`, `order_items_audit`), each with `old_row jsonb`, `new_row jsonb`, `changed_columns jsonb`, `changed_at timestamptz` and an `ASYNC` index on `order_id`.
- Two **PL/pgSQL trigger functions** and **six triggers**, one each for insert, update and delete, on each of the two tables.
- Two more **Lambda functions** (update order, order history) and two more **API Gateway routes**.

### Deploying the solution

Prerequisites: Node.js 24, npm, AWS credentials, and a CDK-bootstrapped account in a region where Aurora DSQL is available.

1. In the `bike-shop-service` folder run `npm i`.
2. In `bike-shop-service/app-config/app-config.ts` replace the placeholder account ids (i.e. `111111111111` for `develop`) with your own AWS account ids.
3. Make sure your AWS credentials are for the `develop` account (i.e. `export AWS_PROFILE=<your-develop-profile>`), and that the account is bootstrapped in `eu-west-1` (`npx cdk bootstrap aws://<account-id>/eu-west-1`).
4. In the `bike-shop-service` folder run `npm run deploy:develop`.
5. In the `bike-shop-service` folder run `npm run send` to place the sample orders, change two of them, and print the audit trail.

To remove the solution run `npm run remove:develop` in the `bike-shop-service` folder.

### Placing and changing orders

```
npm run send
```

```
✔ 201 an enduro bike and two bottles (white glove, £2,529.00)
    order 8f14e45f-ceea-467a-8a36-dedd4bea2543 · event c9f0f895-fb98-4b91-99f5-1fd0297e236d
✔ 201 a set of wheels shipped to ireland (international courier)
✔ 201 a chain and some tyre levers (standard, £26.98)
✖ 400 an order with no items (rejected before it reaches the database)

changing order 8f14e45f-ceea-467a-8a36-dedd4bea2543 (the enduro bike)

✔ 200 packed, ready to go
    status PACKED · total £2,529.00
✔ 200 handed to the courier
    status SHIPPED · total £2,529.00
✖ 400 cancelled after shipping (rejected)
    An order cannot move from SHIPPED to CANCELLED

audit trail for order 8f14e45f-ceea-467a-8a36-dedd4bea2543

  10:14:02.118  c  order      7 columns
  10:14:02.118  c  order_item 7 columns
  10:14:02.118  c  order_item 7 columns
  10:14:03.402  u  order      status: PLACED -> PACKED, updated_by: null -> packing.sam@gilmore-bikes.test
  10:14:03.990  u  order      status: PACKED -> SHIPPED
```

Creating alone would only ever give us insert rows, which CDC could have told us about too. It's the updates that produce the thing only a trigger can see. The rejected change is worth watching as well: nothing was written, so there is no audit row for it either.

### Changing the database schema

The migrations in `bike-shop-service/drizzle` are generated from `stateless/src/db/schema.ts` and committed:

```
npm run db:generate
```

### Running the tests

In the `bike-shop-service` folder run `npm test`, `npm run typecheck` and `npm run synth:develop`. The tests cover the order domain (including the status transitions), the audit timeline builder, all the handlers, and the synthesised CloudFormation for both stacks. They mock AWS calls, so they don't prove deployment, cluster connectivity, or that a trigger ever fired.
