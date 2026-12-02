# Joins

You’re building an order screen for a support team. The `orders` table has order `101`, its status, and the number `1` in a column named `customer_id`. The customer’s name, Ada, lives in `customers`. The screen needs both facts on one line: `101 — Ada — PAID`.

Your first Java implementation fetches the orders, then looks up the customer for each one. It works with three orders. With 300, it can send 301 SQL statements. The database already has both tables, but the application keeps asking it to make one connection between rows at a time.

The next version sends one statement that matches `orders.customer_id` to `customers.id`. PostgreSQL returns the order and customer columns together. Java reads the result instead of making a second request for each order.

Then support asks for a customer screen that includes people who haven’t ordered. The matching rule stays the same, but the rows you need to keep change: a customer with no match must still appear.

**A join combines rows from two inputs using a matching rule and, depending on the join type, can also keep rows that have no match.**

## Start With the Row You Want

Before writing SQL, finish this sentence: “One result row represents ___.” For the order screen, it’s one order with its customer’s name. For a customer screen that lists orders, it’s one customer–order pair, or one row representing a customer with no matching orders. Those are different promises, even though both queries use the same tables.

Use these fixtures in an empty PostgreSQL database. A *primary key* uniquely identifies a row in its table and cannot be `NULL`. A *foreign key* constrains one or more columns to reference a key in the same table or another table. Here, `orders.customer_id` is both a foreign key and `NOT NULL`, so every order must name an existing customer. The constraint does not require every customer to have an order.

```sql
CREATE TABLE customers (
    id bigint PRIMARY KEY,
    name text NOT NULL
);

CREATE TABLE orders (
    id bigint PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers (id),
    status text NOT NULL
);

INSERT INTO customers (id, name) VALUES
    (1, 'Ada'),
    (2, 'Ben'),
    (3, 'Cora');

INSERT INTO orders (id, customer_id, status) VALUES
    (101, 1, 'PAID'),
    (102, 1, 'PENDING'),
    (103, 2, 'PAID');
```

An *inner join* returns one row for each pair that satisfies its matching rule. `ON` states that rule. Here, order `101` can match only one customer because `customers.id` is unique. Ada can still appear twice because two different orders point to her.

```mermaid
flowchart LR
    O["orders: 101, 102, 103"] --> M["Match customer_id to id"]
    C["customers: Ada, Ben, Cora"] --> M
    M --> P["Pairs: 101 Ada, 102 Ada, 103 Ben"]
    M --> U["No pair for Cora"]
```

1. **orders: 101, 102, 103** supplies three order rows, each with a `customer_id`.
2. **customers: Ada, Ben, Cora** supplies three customer rows, each with a unique `id`.
3. **Match customer_id to id** keeps a pair only when the order’s foreign key equals the customer’s primary key.
4. **Pairs: 101 Ada, 102 Ada, 103 Ben** are the inner-join rows. Ada appears twice because she participates in two distinct pairs.
5. **No pair for Cora** means the inner join emits no row for her. It doesn’t mean she’s missing from `customers`.

```sql
SELECT o.id AS order_id, c.name AS customer_name, o.status
FROM orders AS o
INNER JOIN customers AS c ON c.id = o.customer_id
ORDER BY o.id;
```

`o` and `c` are *table aliases*: short names for the two inputs in this query. Qualify `id` with its alias because both tables have an `id`. `order_id` and `customer_name` are *output aliases*: labels for columns in the result. The matching rule uses the ID columns, not the name. Two customers can have the same name without being the same person.

The result, in order, is `101 / Ada / PAID`, `102 / Ada / PENDING`, and `103 / Ben / PAID`. `ORDER BY` establishes that order; the join itself does not. If the screen doesn’t need the customer name or any other customer data, don’t join just because a foreign key exists. The foreign key already guarantees that every order in this example has a customer.

**Key points**
- Decide what one result row represents before choosing a join.
- An inner join emits one row per matching pair, not one row per customer.
- Match on keys that express the relationship; use `ORDER BY` to guarantee order.

## Keep Customers With No Match

A *left join*, also written `LEFT OUTER JOIN`, keeps every row from the input written to the left of `LEFT JOIN`. It emits one row per match when matches exist. For a left row with no match, it emits one row with `NULL` in the right-hand columns. Those `NULL`s are produced for the result; the join does not insert an empty order into the database.

```sql
SELECT c.id AS customer_id, c.name AS customer_name,
       o.id AS order_id, o.status
FROM customers AS c
LEFT JOIN orders AS o ON o.customer_id = c.id
ORDER BY c.id, o.id;
```

Ada gets two rows, Ben gets one, and Cora gets one with `NULL` for `order_id` and `status`. The left join keeps Cora, but it does not reduce Ada to one row. In this query, `order_id IS NULL` is a reliable sign that there was no matching order because an actual order’s primary key cannot be `NULL`.

Now support changes the requirement: “Show every customer and any paid orders.” The word *every* tells you which input to preserve. The word *paid* tells you which order rows qualify as matches.

```mermaid
flowchart TD
    C["Customer row"] --> M{"Any paid order for this ID?"}
    M -->|Yes| P["One row per paid order"]
    M -->|No| N["One row with NULL order columns"]
    P --> R["Report row"]
    N --> R
```

1. **Customer row** starts with one row from `customers`, the preserved input.
2. **Any paid order for this ID?** checks both the key match and the paid status. The question describes the required result, not the way PostgreSQL must search.
3. On **Yes**, **One row per paid order** includes the actual order values. A customer with two paid orders contributes two rows.
4. On **No**, **One row with NULL order columns** keeps the customer in the report. A customer with only pending orders takes this branch too.
5. Both paths produce a **Report row** with the same column labels; only the order values differ.

Here is the mistake: filter the joined rows after the join. `WHERE` keeps only rows for which its condition is true. In SQL, comparing `NULL` to `'PAID'` yields *unknown*, not true, so Cora’s row is removed.

```sql
SELECT c.name AS customer_name, o.id AS order_id
FROM customers AS c
LEFT JOIN orders AS o ON o.customer_id = c.id
WHERE o.status = 'PAID'  -- Removes the row for Cora.
ORDER BY c.id, o.id;
```

Put the filter in `ON` when it defines what counts as a match. Cora then has no eligible match and gets the row with `NULL` order columns.

```sql
SELECT c.name AS customer_name, o.id AS order_id
FROM customers AS c
LEFT JOIN orders AS o
    ON o.customer_id = c.id
   AND o.status = 'PAID'  -- Only paid orders qualify as matches.
ORDER BY c.id, o.id;
```

The corrected rows are `Ada / 101`, `Ben / 103`, and `Cora / NULL`. A useful extra test is a customer with one pending order and no paid order. A `WHERE` clause of `o.status = 'PAID' OR o.id IS NULL` still drops that customer: the pending order matched the key, so the join produced a real, non-null order ID rather than an unmatched row. The condition in `ON` gives the intended result for both kinds of customer.

That doesn’t make `WHERE` wrong in a left join. If support wants only customer `1`, add `WHERE c.id = 1`. That filter deliberately reduces the set of customers. The distinction is between **which pairs qualify** and **which result rows belong in the report**.

**Key points**
- A left join preserves the left input, not a fixed number of rows.
- Put right-hand eligibility conditions in `ON` when unmatched left rows must survive.
- Test customers with no orders and customers with only ineligible orders.

## Under the Hood

From Java, a query starts with a call such as `PreparedStatement.executeQuery()`. `PreparedStatement` is the Java Database Connectivity (JDBC) interface for executing a SQL statement with optional bound values. It is not a promise that PostgreSQL planned the statement when your application started. The Java code and SQL text can exist before a connection is opened. PostgreSQL does the database work when the statement reaches its server, and whether a plan can be reused depends on how the driver submits it and whether the server has a reusable plan for that session.

A *query plan* is a tree of operations, such as reading a table, joining two inputs, and sorting the result. A table read is called a *scan*. For a fresh statement that needs planning, PostgreSQL parses the text into a tree, resolves names and types against the database’s metadata, and applies any relevant rewrite rules. The planner then compares candidate plans before the executor runs the one it selects.

```mermaid
sequenceDiagram
    participant J as Java
    participant B as Backend
    participant P as Planner
    participant X as Executor
    J->>B: Send SQL and values
    B->>B: Parse, resolve, rewrite
    B->>P: Request a plan
    P-->>B: Return chosen plan
    B->>X: Run chosen plan
    X-->>B: Yield rows
    B-->>J: Send result rows
```

1. **Java** sends the SQL and any bound values through the JDBC driver. Values can select rows without changing the SQL structure.
2. **Backend**, the PostgreSQL server process serving that connection, parses and resolves the statement. It must know which `id` belongs to which input before it can plan a join. It also applies relevant rewrites at this stage.
3. **Backend** requests a plan from **Planner** when it needs a fresh one. The planner estimates how many rows will survive each operation and how much work possible plans will do.
4. **Planner** returns its chosen plan to **Backend**. The plan has scans and a join operation, plus any work needed to satisfy `ORDER BY`.
5. **Backend** starts **Executor** on that plan. The executor reads rows, applies conditions, and constructs the query result.
6. **Executor** yields rows to **Backend**. An operation may produce rows as it goes, or need to collect data first. For example, a separate sort generally needs to read its input before it returns sorted rows.
7. **Backend** sends result rows back to **Java**, where the driver exposes them through a JDBC `ResultSet`. The diagram groups result delivery into one arrow; it does not require all rows to be assembled before any are sent.

**Backend**, **Planner**, and **Executor** describe roles in PostgreSQL, not three separate threads. The session’s backend process coordinates the query. A plan can use additional worker processes if it contains parallel work, but you don’t get one worker per matching pair. On the application side, the Java thread making the JDBC call waits for the driver; the database executes its own plan in server processes.

The form of the join and the way it runs are separate choices. An inner join describes *which* rows you want. A *hash join*, *nested loop*, or *merge join* describes *how* PostgreSQL can find pairs. For this order query, the equality `c.id = o.customer_id` can support each approach. The planner may consider available indexes, the order of each input, and the estimated number of rows. An index is a data structure the database can use to find rows by a key without scanning the entire table.

If the planner picks a hash join and uses `customers` as the build input, the executor reads customer rows and builds a *hash table*: an in-memory lookup structure that groups entries by a number computed from the key. During probing, the executor uses each order’s `customer_id` to find the candidate group. A serial hash join can read the first order before building the hash table to check whether there are any orders to probe. Different keys can map to the same group, so the executor still checks equality. A candidate is not a match just because its hash points to the same place.

```mermaid
flowchart TD
    C["Read customers"] --> H["Build table keyed by id"]
    O["Read an order"] --> L["Look up customer_id"]
    H --> L
    L --> E{"Matching key found?"}
    E -->|Yes| P["Emit pair"]
    E -->|No| S["Skip order"]
```

1. **Read customers** supplies the build rows in this example plan.
2. **Build table keyed by id** organizes those rows so later lookups can find candidates without reading all customers again.
3. **Read an order** supplies the next row from the other input. The lookup starts only after the initial build is ready.
4. **Look up customer_id** uses that order’s key and the built table to find candidates.
5. **Matching key found?** compares keys. If several rows actually match, the join must account for all of them; `customers.id` is unique here, so there can be at most one.
6. The **Yes** branch reaches **Emit pair**, yielding the columns from the order and its matching customer.
7. The **No** branch reaches **Skip order** because this is an inner join. With the fixtures and enforced foreign key, none of the orders takes this branch.

The hash table is query-time work, not a permanent index or an application startup cache. If the build input is too large for the memory available to that operation, PostgreSQL can process it in batches using temporary files. The additional reads and writes are one reason a plan that feels fast on fixtures can slow down once the tables grow.

A nested loop instead takes one row from one input and runs the other input for it. That can be a good choice when you select only a few orders and can look up each customer by its primary-key index. The order and the customer lookup still happen within one server statement; this is not the application’s 301 round trips. If many more order rows arrive than the planner estimated, a lookup that’s cheap once can become expensive when repeated.

A merge join reads inputs ordered by their join keys and advances the input whose current key comes first in that sort order until the keys line up or an input runs out. The order can come from an index scan or a sort in the plan. When matching keys repeat, the executor must still produce the valid pairs for those keys. The cost of getting both inputs into order is part of deciding whether that approach is worth using.

### See It Yourself

In `psql`, ask PostgreSQL to execute the order query and show the operations it used. Run this first on the fixtures, then add `WHERE o.id = 101` before `ORDER BY` and run it again. On tiny tables the plan may stay the same; the comparison is useful even when nothing changes.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT o.id AS order_id, c.name AS customer_name, o.status
FROM orders AS o
JOIN customers AS c ON c.id = o.customer_id
ORDER BY o.id;
```

Find the join operation and the two inputs below it. Compare its estimated `rows` with `actual rows`. When a node runs more than once, read `loops` alongside `actual rows`: the actual row figure is per loop on average. With a nested loop, look at how often the inner input ran. With a hash join, find the hash operation and its batch information. If you see a separate sort, check its position and `Sort Key`: it may supply a join’s input order rather than the query’s final `ORDER BY`. Buffer statistics show page access, including shared-buffer hits and reads. PostgreSQL 19 includes them by default with `EXPLAIN ANALYZE`, so `BUFFERS` is optional here. `ANALYZE` runs the statement, so use plain `EXPLAIN` first if executing a large query would add load you don’t want.

**Key points**
- Join type defines the result; the plan determines how the database produces it.
- PostgreSQL plans on the server, and the executor builds structures such as a hash table at query time.
- Read row estimates, actual rows, and loop counts together before blaming a join algorithm.

## Control the Work and the Result Size

The original application pattern is called *N+1*: one statement fetches `N` rows, and then the application issues one more statement for each row. Replacing it with a join eliminates those extra statements for this screen. It doesn’t make every join cheap. The database still reads inputs and produces result rows, the network still carries those rows, and Java still has to read them.

The main size risk is *fan-out*: one row matches several rows on the other side. Ada’s two orders already demonstrate it. Matching more than one independent collection can multiply the result. Suppose the customer screen also joins a `support_tickets` input by customer ID. If Ada has two orders and three tickets, the database returns six order–ticket pairs. Each pair satisfies the query: there is nothing in the matching rules that ties a particular order to a particular ticket.

```mermaid
flowchart TD
    A["Ada"] --> O["Two matching orders"]
    A --> T["Three matching tickets"]
    O --> P["Six order and ticket pairs"]
    T --> P
    P --> J["Six rows sent to Java"]
```

1. **Ada** supplies one customer ID used to match both inputs independently.
2. **Two matching orders** gives each of Ada’s orders a place in the result.
3. **Three matching tickets** gives each of Ada’s tickets a place in the result, with no condition tying a ticket to one order.
4. **Six order and ticket pairs** result because every one of the two orders can be paired with every one of the three tickets.
5. **Six rows sent to Java** is what the application receives if it requests those order and ticket rows together. Repeated customer values are expected.

If the screen needs two separate lists, use one query for orders and another for tickets. If it needs those lists for several customers, fetch each list for the whole selected set of customer IDs, not one customer at a time. You trade an extra statement for returning each collection separately. That can reduce result rows and repeated data when both collections have many matches for the same customer. Decide separately whether related reads must see a consistent version of the data if writes can occur between them.

Pick the columns the screen uses. `SELECT *` pulls extra values across the connection and can return multiple columns named `id`. That is unnecessary work and a source of ambiguous lookups by label in Java. Explicit column names and aliases turn the result into a contract you can test. Where an outer join can supply `NULL`, preserve it in the result mapping instead of confusing “no order” with order `0`.

Limit the result the way the screen actually consumes it. For an **order** screen, a limit on the joined rows is appropriate because each row represents an order. This query requests at most 50 rows for one customer, highest order ID first. If the product requires chronological order and IDs are not guaranteed to follow it, use the actual ordering column with a unique tie-breaker rather than assuming ID order means time order.

```sql
SELECT o.id AS order_id, c.name AS customer_name, o.status
FROM orders AS o
JOIN customers AS c ON c.id = o.customer_id
WHERE c.id = 1
ORDER BY o.id DESC
LIMIT 50;
```

For a **customer** screen, adding `LIMIT 50` after joining to orders caps the result at 50 joined rows; it counts rows, not distinct customers. One customer with 50 orders could fill the result by themselves. Select the intended set of customers first, then fetch their orders. Even then, cap the order history if a single customer can have far more orders than the screen can display. A cap on customer count is not a cap on child rows.

Check the plan on data with realistic row counts and uneven activity. Maybe most customers have one order, while a few have thousands. A fixture with three orders cannot tell you the cost of reading the busiest customer’s rows. PostgreSQL creates an index for each primary key in this example, but declaring the foreign key does not create an index on `orders.customer_id`. If looking up a customer’s orders is frequent and usually selects a small portion of the table, that column is an index candidate. Check the plan before and after adding it. An index costs storage and maintenance on writes, and a query that reads most orders may be better served by a scan.

**Key points**
- Fewer statements do not guarantee fewer result rows.
- Independent one-to-many matches can multiply the result before Java sees it.
- Limit the entity the screen displays, and inspect plans on representative data.

## What a Join Is NOT

```mermaid
flowchart TD
    Q["Choose what the result needs"] -->|Match related rows| J["JOIN"]
    Q -->|Stack compatible rows| U["UNION ALL"]
    Q -->|Require a valid reference| F["FOREIGN KEY"]
    Q -->|Return one row per customer| G["Choose a one-row rule"]
```

1. **Choose what the result needs** asks whether you want to shape query results or enforce a rule on stored data.
2. **Match related rows** leads to **JOIN**, which combines columns from rows that satisfy a matching rule.
3. **Stack compatible rows** leads to **UNION ALL**, which appends results with the same number of columns and compatible types in corresponding positions.
4. **Require a valid reference** leads to **FOREIGN KEY**, which enforces the relationship on stored data rather than returning rows.
5. **Return one row per customer** leads to **Choose a one-row rule**, because matching a customer to many orders won’t choose a single order or summarize them for you.

### Not a Way to Stack Two Lists

A join puts columns from related rows side by side. `UNION ALL` combines the rows from both results without matching rows or removing duplicates. If support asks for IDs of both customers and orders as a single labeled list, don’t try to match a customer ID to an order ID. The numbers come from different sets of identifiers.

```sql
SELECT 'customer' AS item_type, id AS item_id
FROM customers
UNION ALL  -- Stack the two result sets.
SELECT 'order', id
FROM orders
ORDER BY item_type, item_id;
```

This returns six labeled rows. `ORDER BY` defines their final order; `UNION ALL` alone does not promise that the first query’s rows appear first.

### Not a Rule That Protects Stored Data

You can join columns even if there’s no foreign key between them. If some order refers to a customer that does not exist, an inner join can hide the problem by omitting that order. A foreign key prevents the invalid reference instead of leaving each read to discover or mask it.

The reverse is also true: a foreign key doesn’t write your query for you. `ON c.id = o.id` is legal SQL because both columns can be compared, but it compares customer IDs with order IDs. That query returns no rows on the fixtures and could return accidental matches on another dataset. Review the meaning of both columns, not just their names or types.

### Not a Way to Pick One Match

If Ada has two orders, the join returns two pairs. `DISTINCT` removes rows that have equal values in all selected columns; it cannot tell which order support cares about. Selecting only `DISTINCT c.name` can even merge different customers who happen to share a name.

If the question is “Which customers have a paid order?”, the requirement is about whether a match exists, not which order to display. SQL’s `EXISTS` tests whether a query returns any row. It lets the outer `SELECT` return just customer rows.

```sql
SELECT c.id AS customer_id, c.name AS customer_name
FROM customers AS c
WHERE EXISTS (
    SELECT 1
    FROM orders AS o
    WHERE o.customer_id = c.id
      AND o.status = 'PAID'
)
ORDER BY c.id;
```

That returns Ada and Ben once each, even if either has more than one paid order. If support instead asks for *the latest* order, define what “latest” means and how to break ties. That is a different rule from testing for a match.

**Key points**
- Use `UNION ALL` to append compatible rows, not to match them.
- Use a foreign key to enforce references; verify the join condition separately.
- Ask whether you need all matches, any match, or one match chosen by a rule.

## Putting It All Together

Implement the paid-orders customer screen as one parameterized query. The screen takes a status value, keeps all customers, and displays each matching order. A `DataSource` is the JDBC interface the application uses to obtain database connections. Supply it to the reader’s constructor so the reader doesn’t have to create or configure connections itself.

```mermaid
flowchart LR
    S["Support screen"] --> R["CustomerOrderReader"]
    R --> D["PostgreSQL left join"]
    D --> J["JDBC result rows"]
    J --> V["CustomerOrderRow list"]
```

1. **Support screen** requests customers with orders of status `PAID`, while still including customers without a paid order.
2. **CustomerOrderReader** gets a connection and binds the status as a query value. It does not construct new SQL by concatenating the status.
3. **PostgreSQL left join** checks the key and status conditions together, preserving customers that have no eligible order.
4. **JDBC result rows** carry explicit column labels and a SQL `NULL` for the missing order ID.
5. **CustomerOrderRow list** contains one Java record per result row. More than one matching order means more than one record for that customer.

`CustomerOrderReader.java`:

```java
package com.example.joins;

import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;

public final class CustomerOrderReader {
    private static final String SELECT_CUSTOMER_ORDERS = """
            SELECT c.id AS customer_id, c.name AS customer_name,
                   o.id AS order_id
            FROM customers AS c
            LEFT JOIN orders AS o
                ON o.customer_id = c.id
               AND o.status = ?
            ORDER BY c.id, o.id
            """;

    private final DataSource dataSource;

    public CustomerOrderReader(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public List<CustomerOrderRow> findCustomersWithOrders(String status)
            throws SQLException {
        var rows = new ArrayList<CustomerOrderRow>();

        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(SELECT_CUSTOMER_ORDERS)) {
            statement.setString(1, status);

            try (var result = statement.executeQuery()) {
                while (result.next()) {
                    rows.add(new CustomerOrderRow(
                            result.getLong("customer_id"),
                            result.getString("customer_name"),
                            result.getObject("order_id", Long.class)));
                }
            }
        }

        return List.copyOf(rows);
    }

    public record CustomerOrderRow(long customerId, String customerName, Long orderId) {
    }
}
```

`javax.sql.DataSource` is part of Java SE, not a legacy Java EE import. The method uses a primitive `long` for the customer ID because the left input supplies a real customer row, and a nullable `Long` for `orderId` because the join may not find an order. Using `getLong` for the order ID without calling `wasNull()` would lose that distinction: JDBC returns zero from `getLong` for a SQL `NULL`. Try-with-resources closes the result, statement, and connection even if mapping fails.

With the fixtures, calling `findCustomersWithOrders("PAID")` returns three records: Ada with `101`, Ben with `103`, and Cora with `null`. Calling it with `"PENDING"` returns Ada with `102`, then Ben and Cora with `null`. The second case proves that a customer who has orders but none of the requested status is still kept. Add a second paid order for Ada and verify that the paid query then returns two separate Ada records. These checks pin down what the query promises rather than merely verifying that it runs.

The method deliberately collects all results so the introductory example stays focused on matching and mapping. On a large or frequently accessed screen, don’t ship it as an unbounded read. First decide how many customers and orders the screen can show, bound both where needed, then inspect the plan and verify that the application receives the rows it expects. One SQL statement is an improvement over N+1 only if it still does the right work for the request.

**Key points**
- Name the row you want, then choose the match rule and which input to preserve.
- Bind values, label output columns, and preserve SQL `NULL` when mapping rows.
- Verify no match, one match, and multiple matches before measuring performance.
