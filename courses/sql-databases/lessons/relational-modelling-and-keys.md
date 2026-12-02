# Relational Modelling and Keys

Maya buys two blue mugs in one order. One costs $12.99 and the other costs $9.99 because a promotion applies to only one mug. The checkout service stores both purchases in an order field called `items`. It works until support needs to correct the quantity on just the discounted purchase.

The first fix is to give each purchase its own row. Now the service can change one purchase without rewriting the others. But if it identifies a purchase by order and product, both mugs still have the same identifier. The service needs to distinguish the two lines even though they refer to the same mug.

The team gives each line a number within its order. Line 2 now means something precise: the second line of this particular order. Each line also records the price actually charged, so changing the mug’s catalogue price cannot change what Maya paid.

The team then asks PostgreSQL to enforce the rules. Two writers cannot create the same line in the same order, and neither can record a line for a product that does not exist. The rules hold whether the write comes from checkout, an import job, or a developer running SQL.

**Relational modelling is deciding what each table row represents and using keys to identify rows and enforce the relationships between them.**

## Start With What One Row Means

A table holds rows with the same named columns. A row represents one occurrence of whatever the table describes, and each column records one fact about that occurrence. Before choosing column types, finish this sentence for every table: “One row represents exactly one ___.”

For the shop, the answers are one customer account, one catalogue product, one order, and one order line. An order line is one purchase entry on an order. It can record several units at the same price, or it can sit alongside another line for the same product at a different price. That distinction is why an order line is not just a product attached to an order.

A relationship connects rows. Its *cardinality* describes how many rows can participate on each side. One customer can place many orders, but each order belongs to one customer. That is a one-to-many relationship. Its *optionality* tells you whether zero is allowed: a customer can exist before placing an order, but in this shop an order cannot exist without a customer.

```mermaid
flowchart LR
    Customer["Customer"] -->|"places zero or more"| Order["Order"]
    Order -->|"contains zero or more"| Line["Order line"]
    Product["Product"] -->|"appears on zero or more"| Line
```
1. A **Customer** places zero or more **Order** rows. A newly registered customer has none, but each order belongs to exactly one customer.
2. An **Order** contains zero or more **Order line** rows as far as this schema is concerned. Each line belongs to exactly one order. The checkout operation will create an order and its initial lines together, but the relationship alone does not require a line.
3. A **Product** appears on zero or more **Order line** rows. Each line points to exactly one product. Across the lines, one order can contain many products and one product can appear in many orders. That makes orders and products many-to-many.

The line is sometimes called an *association table row*: it connects an order to a product. In this case it also has facts of its own, such as quantity and price. Neither fact belongs to the order as a whole, and neither belongs to the product for all time.

Compare that with this first attempt:

```sql
CREATE TEMP TABLE packed_orders (
    order_id bigint PRIMARY KEY,
    items text NOT NULL
);

INSERT INTO packed_orders (order_id, items)
VALUES (42, 'MUG-01:1:1299,MUG-01:1:999'); -- Two purchase entries inside one string.
```

PostgreSQL can tell whether the whole string is missing. An ordinary foreign key cannot verify the individual product references inside the string, but a `CHECK` constraint can enforce the format and require a positive quantity in every entry. Editing one entry still requires interpreting the packed format and replacing the column value. Checkout and import tools can share that logic in a database function.

Giving each entry a row costs more rows and introduces a relationship you have to model. In exchange, each entry can be identified, validated, and updated independently. That is a useful trade when you act on individual entries. You would not split apart an opaque receipt document that you only ever store and retrieve whole; the document and the editable purchases serve different purposes.

**Key points**
- Write down what one row means before choosing its identifier.
- Describe every relationship in both directions, including whether zero is allowed.
- Give an association its own table when the association has facts or an identity of its own.

## Put the Keys in the Schema

A *key* is a column or group of columns whose values identify a row. A *candidate key* is a minimal set that can do this: it is unique, it is never missing, and none of its columns can be dropped without losing that guarantee. A *primary key* is the candidate you choose as the table’s main identifier. Other candidate keys are *alternate keys*. In the model below, `NOT NULL` makes an alternate key required and `UNIQUE` prevents two rows from claiming the same value.

A *natural key* comes from the business, such as the shop’s stock-keeping unit, or SKU. A *surrogate key* is an identifier assigned for the purpose of referring to a row, such as `product_id`. The shop keeps both: staff look up products by SKU, while orders refer to the assigned ID. If the warehouse renames a SKU, the order lines still refer to the same product. The assigned ID does not make the SKU uniqueness rule redundant.

A *composite key* uses more than one column. An order line uses `(order_id, line_no)`: many orders can have a line 1, and an order can have many lines, but only one row can be line 1 of a particular order. The combination `(order_id, product_id)` would describe a different rule: a product may appear only once per order. That rule would reject Maya’s second mug line.

A *foreign key* requires a value in one table to match a key in a referenced table, unless the reference is allowed to be missing. It often points to a primary key, though PostgreSQL also supports references to suitable unique columns. The order line’s `product_id` is a foreign key: it identifies the product being purchased. The order line’s own identity remains `(order_id, line_no)`.

```mermaid
flowchart LR
    SKU["SKU MUG-01"] --> Product["Product row"]
    ID["Product ID 7"] --> Product
    Line["Order line with product ID 7"] --> ID
```
1. **SKU MUG-01** identifies the **Product row** through the alternate key. The shop cannot assign that SKU to two products at once.
2. **Product ID 7** identifies the same **Product row** through the primary key. The number is illustrative and is independent of the SKU.
3. **Order line with product ID 7** stores **Product ID 7** as its foreign-key value. The line stores a reference, not a second copy of the catalogue row.

Save the schema as `01-schema.sql`. `CREATE TABLE` defines a table and its *constraints*, which are rules PostgreSQL enforces on writes. A `CHECK` constraint tests a rule about the row, such as whether a quantity is positive. A column declared `GENERATED ALWAYS AS IDENTITY` gets a database-generated value when the insert omits it. The separate `PRIMARY KEY` constraint makes that value a key.

```sql
CREATE TABLE customers (
    customer_id bigint GENERATED ALWAYS AS IDENTITY,
    email text NOT NULL,
    CONSTRAINT customers_pkey PRIMARY KEY (customer_id),
    CONSTRAINT customers_email_key UNIQUE (email)
);

CREATE TABLE products (
    product_id bigint GENERATED ALWAYS AS IDENTITY,
    sku text NOT NULL,
    name text NOT NULL,
    list_price_cents bigint NOT NULL CHECK (list_price_cents >= 0),
    CONSTRAINT products_pkey PRIMARY KEY (product_id),
    CONSTRAINT products_sku_key UNIQUE (sku)
);

CREATE TABLE customer_orders (
    order_id bigint GENERATED ALWAYS AS IDENTITY,
    customer_id bigint NOT NULL,
    CONSTRAINT customer_orders_pkey PRIMARY KEY (order_id),
    CONSTRAINT customer_orders_customer_fk
        FOREIGN KEY (customer_id) REFERENCES customers (customer_id)
        ON DELETE RESTRICT
);

CREATE TABLE order_items (
    order_id bigint NOT NULL,
    line_no integer NOT NULL CHECK (line_no > 0),
    product_id bigint NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
    CONSTRAINT order_items_pkey PRIMARY KEY (order_id, line_no),
    CONSTRAINT order_items_order_fk
        FOREIGN KEY (order_id) REFERENCES customer_orders (order_id)
        ON DELETE CASCADE,
    CONSTRAINT order_items_product_fk
        FOREIGN KEY (product_id) REFERENCES products (product_id)
        ON DELETE RESTRICT
);
```

`NOT NULL` on the three foreign-key columns makes each reference mandatory. `ON DELETE RESTRICT` rejects deletion of a customer or product that is still referenced. `ON DELETE CASCADE` removes an order’s lines when you delete that order. A line has no meaning without its order, but that does not mean the application should let someone delete a completed purchase. The deletion rule and the decision to permit deletion are separate.

`list_price_cents` and `unit_price_cents` are different facts. The first is the current advertised price. The second is what a specific line was charged, in this example in a single currency. Updating the catalogue should not update old lines. Likewise, the uniqueness rule on `email` does not normalize addresses. If login treats two spellings as equivalent, decide what value to store before you rely on that rule.

**Key points**
- Use a primary key to identify the row, and keep separate uniqueness rules for business identifiers.
- Use a composite key when the combination, not either column alone, identifies the row.
- Use a foreign key to enforce a reference and `NOT NULL` to make it required.
- Choose what happens on deletion explicitly, based on whether the referenced history must survive.

## Under the Hood

The work starts when you run `CREATE TABLE`, before the Java application sends an insert. PostgreSQL records the tables and their rules in *system catalogues*, which are tables that describe database objects. For a primary-key or unique constraint like the ones in this schema, it also creates a unique B-tree index. A B-tree is an ordered search structure: PostgreSQL can descend through its pages to the relevant key instead of reading every table row. The index stores key values and references to row locations. An ordinary foreign key does not create a new index on the referencing columns; the referenced key already has a unique lookup structure.

Those objects live in the database. Restarting the Java service does not rebuild them. At write time, the Java Database Connectivity API, or JDBC, hands the SQL and parameter values to the PostgreSQL driver. On the server, a *backend* process handles the physical connection. Two concurrent connections can therefore attempt competing writes even if both Java callers are running the same code.

A *transaction* groups work that PostgreSQL commits or rolls back as a unit. The diagram follows a successful `addLine` call on a connection that is already in an explicit transaction. The update count means the statement succeeded; the caller commits separately. Here, the *heap* is the table storage where PostgreSQL keeps row versions, and the *key index* is the B-tree for `order_items_pkey`.

```mermaid
sequenceDiagram
    participant App as Java
    participant Db as Backend
    participant Rows as Heap
    participant Key as Key index
    participant Ref as FK checks
    App->>Db: Execute line insert
    Db->>Db: Check row constraints
    Db->>Rows: Write pending row version
    Db->>Key: Insert line key
    Db->>Ref: Check order and product
    Ref-->>Db: Parent keys found
    Db-->>App: Return update count
    App->>Db: Commit transaction
    Db-->>App: Confirm commit
```
1. **Java** calls `PreparedStatement.executeUpdate()` after binding the order ID, line number, product ID, quantity, and price. The **Backend** receives the insert and its values. The Java code does not query the database first to decide whether those IDs are valid.
2. The **Backend** runs the insert through PostgreSQL’s executor, the part of the server that executes the statement. On this path, `ExecInsert` calls `ExecConstraints` to check rules such as `NOT NULL` and `quantity > 0` before storing the row. A quantity of zero stops this insert here.
3. The **Backend** writes a pending row version to the **Heap**. PostgreSQL’s table-storage interface exposes this operation as `table_tuple_insert`. Writing the version does not make it a committed row that an ordinary query in another transaction can see.
4. The **Backend** adds the `(order_id, line_no)` entry to the **Key index** through `ExecInsertIndexTuples`. The B-tree code checks for a conflicting key as part of insertion. If another transaction has inserted the same key but not finished, the uniqueness check can wait for that transaction’s outcome. A separate Java existence check cannot make that decision safely.
5. The **Backend** runs the **FK checks**. PostgreSQL implements these checks with internal triggers, which are database routines scheduled by row changes. For these foreign keys, the insert checks run before a successful statement response. `RI_FKey_check_ins` is the entry point for checking the referenced row on an insert.
6. The **FK checks** report success to the **Backend** only if both referenced keys exist. PostgreSQL also protects matched rows against concurrent deletion or changes to their referenced keys while the inserting transaction is open. Otherwise, another writer could remove the product after the check but before this insert committed.
7. The **Backend** returns the update count to **Java**. An insert of one row returns `1`. A duplicate line key or a missing product instead fails the statement; any row or index work performed before the failure cannot become a committed line.
8. **Java** asks the **Backend** to commit the transaction. This is a separate choice when the caller groups several statements, such as creating an order header and its initial lines.
9. The **Backend** confirms the commit to **Java**. Later transactions can see the committed line according to their visibility rules. With JDBC auto-commit enabled for a standalone insert, the caller does not send this separate commit.

The distinction between row checks, uniqueness checks, and reference checks explains where error handling belongs. Java can reject an obviously bad quantity early to give a clearer message. It cannot settle which of two concurrent inserts owns the same line number. That decision belongs to the database operation that writes the row. If an insert fails inside an explicit PostgreSQL transaction, roll back before reusing that transaction’s connection for more work.

### See It Yourself

After applying `01-schema.sql`, use `psql`, PostgreSQL’s interactive terminal, to inspect the constraints for `order_items`. The definition tells you which values are checked; the supporting index shows where PostgreSQL has a unique key to use.

```sql
SELECT conname,
       contype,
       conindid::regclass AS supporting_index,
       pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'order_items'::regclass
  AND contype IN ('p', 'f')
ORDER BY conname;
```

The `p` row is the line’s primary key and points to `order_items_pkey`. The two `f` rows are foreign keys. Their supporting indexes belong to `customer_orders` and `products`, not to `order_items`. This is a useful distinction when you later investigate why a parent deletion is slow.

After loading the fixture in the last section, try the duplicate below by itself at the interactive prompt, outside an explicit transaction. `\errverbose` displays the last server error with more detail. Look for SQLSTATE `23505`, the error code for a uniqueness violation, and the constraint name `order_items_pkey`.

```sql
INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents)
VALUES (:order_id, 1, :product_id, 1, 1299); -- Line 1 already exists.

\errverbose
```

**Key points**
- PostgreSQL creates the constraint metadata and key indexes when you apply the schema, not when Java starts.
- A line insert checks row values, adds its key to the index, and verifies both references before reporting success.
- In an explicit transaction, a successful update count is not a commit.

## Keep the Model Working in Production

Suppose two catalogue imports both discover a new SKU, `MUG-02`. The tempting design is to query first and insert only if the query finds nothing. A miss means that the query did not see a row. It does not reserve the SKU. Putting the query and insert in the same ordinary transaction does not make a miss a reservation.

```sql
BEGIN;

SELECT product_id FROM products WHERE sku = 'MUG-02'; -- A miss does not reserve the SKU.

INSERT INTO products (sku, name, list_price_cents)
VALUES ('MUG-02', 'Green mug', 1499);

COMMIT;
```

The query may still be useful if the business operation needs to inspect an existing product. It is the wrong place to guarantee uniqueness. With `products_sku_key` in place, here is one way the competing writes can play out:

```mermaid
sequenceDiagram
    participant A as Writer A
    participant Db as PostgreSQL
    participant B as Writer B
    A->>Db: Look up MUG-02
    Db-->>A: No row
    B->>Db: Look up MUG-02
    Db-->>B: No row
    A->>Db: Insert MUG-02
    B->>Db: Try to insert MUG-02
    A->>Db: Commit
    Db-->>B: Reject duplicate key
```
1. **Writer A** asks **PostgreSQL** whether `MUG-02` exists.
2. **PostgreSQL** tells **Writer A** there is no visible row. No SKU is reserved.
3. **Writer B** asks **PostgreSQL** the same question on another connection.
4. **PostgreSQL** tells **Writer B** there is no visible row either. Both observations can be correct.
5. **Writer A** inserts `MUG-02` in **PostgreSQL** but leaves its transaction open.
6. **Writer B** tries the same insert. **PostgreSQL** detects the pending conflict in the unique index and can wait for **Writer A** rather than assuming its row will survive.
7. **Writer A** commits in **PostgreSQL**, making its claim on the SKU permanent unless the row is later changed or removed.
8. **PostgreSQL** rejects **Writer B**’s insert with a uniqueness violation. If **Writer A** had rolled back instead, **Writer B** could proceed, assuming nothing else claimed the key.

For an operation that means “create a new product,” issue the insert and handle a duplicate as a real outcome. `RETURNING` asks PostgreSQL to send back the assigned ID from a successful insert.

```sql
INSERT INTO products (sku, name, list_price_cents)
VALUES ('MUG-02', 'Green mug', 1499)
RETURNING product_id; -- The unique constraint decides who claims the SKU.
```

When many writers compete for the same key, a long transaction can make others wait even if the individual inserts are fast. Keep unrelated network calls out of the write transaction. Once the database reports a committed duplicate, retrying the same insert unchanged does not fix it. The caller has to decide whether the existing row is acceptable or the input is in conflict.

Also think about lookups in both directions. Inserting a line checks that its product exists by looking toward the referenced key. Deleting a product checks in the other direction: are there any lines referencing this product? Without a useful index on `order_items.product_id`, PostgreSQL may have to scan the lines to answer that question. With many orders, even a deletion that will eventually be rejected can do substantial work.

```sql
CREATE INDEX order_items_product_id_idx
    ON order_items (product_id); -- Find lines that reference a product.

CREATE INDEX customer_orders_customer_id_idx
    ON customer_orders (customer_id); -- Find orders that reference a customer.
```

You do not need another index on `order_items(order_id)` just to find an order’s lines. `order_id` is the first column in the existing `(order_id, line_no)` B-tree, so all entries for that order are grouped together. Indexes cost disk space and must be maintained as rows change. Add ones that serve a lookup rather than creating one mechanically for every constraint.

A cascade can also be expensive. Deleting an order with many lines still performs those line deletions in the same transaction. If completed purchases have to remain available for support or accounting, consider retaining the order and recording its cancellation instead. A convenient cascade should not define your history policy.

**Key points**
- Do not treat “not found” as a reservation; enforce uniqueness in the write.
- Expect competing writes to wait on open transactions, even when the SQL is short.
- Consider indexes on the referencing side, without duplicating an existing useful index.
- Treat a cascade as real write work and a deliberate decision about what may be removed.

## What Relational Modelling Is NOT

Three requirements often get bundled together: give a row a number, require it to point somewhere, and make a complete purchase. They need different rules.

```mermaid
flowchart LR
    Rule["Requirement"] --> ID["Assign a number"]
    Rule --> Parent["Require a parent"]
    Rule --> Line["Require at least one line"]
```
1. If the **Requirement** is **Assign a number**, identity generation supplies a value. A key constraint is what makes that value unique in the table.
2. If the **Requirement** is **Require a parent**, a foreign key checks the reference, and `NOT NULL` disallows a missing value.
3. If the **Requirement** is **Require at least one line**, you are making a claim about the order’s children. A foreign key on the lines does not express that claim.

### Not a Number Generator

Identity generation answers “What ID should I use when the insert omits it?” A primary key answers “Can two rows have this ID?” The difference is easy to see with a `BY DEFAULT` identity column, which allows an explicit value.

```sql
CREATE TEMP TABLE generated_only (
    id bigint GENERATED BY DEFAULT AS IDENTITY
);

INSERT INTO generated_only (id) VALUES (7), (7); -- Both rows are allowed.

CREATE TEMP TABLE generated_and_keyed (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY -- Duplicate values are rejected.
);
```

An identity is also not a promise of consecutive numbers. A write can obtain a number and then fail or roll back without giving it back for reuse. Use an identity for an internal reference. If the business needs a separately governed document number, model that requirement explicitly.

### Not a Required Reference by Itself

Sometimes a missing relationship is correct. A catalogue product may have a replacement product, but most products do not. `NULL` represents the missing reference in the example below. PostgreSQL accepts it because the foreign-key column is nullable. When a value is provided, it must identify an existing product.

```sql
CREATE TEMP TABLE replacement_example (
    product_id bigint PRIMARY KEY,
    replacement_product_id bigint REFERENCES replacement_example (product_id)
);

INSERT INTO replacement_example (product_id, replacement_product_id)
VALUES (1, NULL); -- No replacement is a valid state.

INSERT INTO replacement_example (product_id, replacement_product_id)
VALUES (2, 1);
```

Requiredness matters for alternate keys too. A plain `UNIQUE` constraint in PostgreSQL allows multiple `NULL` values by default. That is why the catalogue declares `sku` both `NOT NULL` and `UNIQUE`. Every product has to claim a SKU, and every claim has to be distinct.

### Not the Whole Business Rulebook

The line’s foreign key says “every line belongs to an existing order,” not “every order has a line.” With the final fixture loaded, the following insert succeeds. The rollback discards the inserted order, but the generated order ID is not reclaimed.

```sql
BEGIN;

INSERT INTO customer_orders (customer_id)
VALUES (:customer_id); -- No line is required by the foreign key.

ROLLBACK;
```

Have checkout write the order and its initial lines in one transaction, and commit only if all writes succeed. That prevents a failed line insert from leaving an empty order *on that path*. It does not prevent a different writer from inserting an order by itself. If empty orders must be impossible for all writers, make that a separate integrity requirement instead of crediting the foreign key with a rule it does not enforce.

**Key points**
- Value generation, uniqueness, and requiredness are separate rules.
- A nullable foreign key models an optional relationship.
- A foreign key constrains the referencing row; it does not require the referenced row to have children.

## Putting It All Together

Keep the Java writer small. It supplies the values for one order line, PostgreSQL applies the model, and the caller decides whether that write is part of a larger transaction. The writer accepts the caller’s JDBC `Connection` through its constructor. One instance belongs to one unit of work; do not share it across concurrent requests.

```mermaid
flowchart LR
    Java["Java writer"] --> Insert["Database insert"]
    Insert -->|"Rules pass"| Success["One line accepted"]
    Insert -->|"A rule fails"| Failure["Statement rejected"]
```
1. The **Java writer** sends a **Database insert**, binding the order, line number, product, quantity, and charged price as typed parameters.
2. If the rules pass, **One line accepted** means the statement affected one row. If auto-commit is off, that row still depends on the caller committing.
3. If a rule fails, **Statement rejected** means the driver reports a `SQLException`. The caller can use its SQLSTATE to distinguish a duplicate key from a missing reference and handle the failed transaction if there is one.

```java
package com.example.shop;

import java.sql.Connection;
import java.sql.SQLException;
import java.util.Objects;

public final class OrderLineWriter {
    private final Connection connection;

    public OrderLineWriter(Connection connection) {
        this.connection = Objects.requireNonNull(connection);
    }

    public int addLine(
            long orderId,
            int lineNo,
            long productId,
            int quantity,
            long unitPriceCents) throws SQLException {
        String sql = """
                INSERT INTO order_items
                    (order_id, line_no, product_id, quantity, unit_price_cents)
                VALUES (?, ?, ?, ?, ?)
                """;

        try (var statement = connection.prepareStatement(sql)) {
            statement.setLong(1, orderId);
            statement.setInt(2, lineNo);
            statement.setLong(3, productId);
            statement.setInt(4, quantity);
            statement.setLong(5, unitPriceCents);
            return statement.executeUpdate();
        }
    }
}
```

The method closes the statement it created, not the connection it borrowed. The caller must supply a price from checkout’s pricing decision rather than accepting a client-supplied price as authoritative. The database can tell whether a price is nonnegative; it cannot tell whether that price was the one Maya was offered.

To exercise the same model directly, create a fresh local database with `createdb`, PostgreSQL’s database-creation command, and open `psql`. The commands assume your local PostgreSQL user can create a database.

```bash
createdb keyshop
psql -X -d keyshop
```

Save this fixture as `02-demo.sql`. In `psql`, `\gset` runs the preceding statement and saves each column of its single returned row as a variable. The script uses the IDs the database actually assigned rather than assuming they start at a particular value.

```sql
BEGIN;

INSERT INTO customers (email)
VALUES ('maya@example.com')
RETURNING customer_id \gset

INSERT INTO products (sku, name, list_price_cents)
VALUES ('MUG-01', 'Blue mug', 1299)
RETURNING product_id \gset

INSERT INTO customer_orders (customer_id)
VALUES (:customer_id)
RETURNING order_id \gset

INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents)
VALUES (:order_id, 1, :product_id, 1, 1299),
       (:order_id, 2, :product_id, 1, 999); -- Same product, distinct line keys.

COMMIT;
```

Load both files from the interactive prompt. Keep that session open so the fixture’s variables are available for the checks.

```sql
\set ON_ERROR_STOP on
\i 01-schema.sql
\i 02-demo.sql
```

First, change the catalogue price and inspect the two lines. You should still see the same product on both, with line prices of `1299` and `999`. Roll back the catalogue change so you can repeat the check.

```sql
BEGIN;

UPDATE products
SET list_price_cents = 1599
WHERE product_id = :product_id;

SELECT line_no, product_id, quantity, unit_price_cents
FROM order_items
WHERE order_id = :order_id
ORDER BY line_no;

ROLLBACK;
```

Then try a new line number with a product ID that is absent from the fresh fixture. Run this outside an explicit transaction. A free line number is not enough: PostgreSQL rejects the insert with SQLSTATE `23503`, the foreign-key violation code, and identifies `order_items_product_fk` as the failed rule.

```sql
INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents)
VALUES (:order_id, 3, -1, 1, 1299); -- The line key is free, but the product is absent.

\errverbose
```

The model now answers the support question directly. Line 2 of Maya’s order identifies exactly one row. That row still knows which mug it refers to, but it keeps its own charged price. PostgreSQL does not need to interpret a packed string or trust one particular Java caller to keep those facts straight.

**Key points**
- Write tests for both allowed cases and rejected cases: repeat products, duplicate line keys, and missing references.
- Keep stable references separate from business facts that must preserve their historical values.
- Let Java express the intended write and PostgreSQL enforce the rules shared by all writers.
