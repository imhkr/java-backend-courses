# Subqueries and CTEs

At 9 a.m., an operations analyst asks for a report: “Show me the customers who have paid for at least one order this month and have no unresolved support cases.” You have three tables, and joining them seems like the quickest way to get an answer.

Then Ada, who paid for two orders, appears twice. If you add support cases to the same join, you have to distinguish a customer with no cases from one whose cases are all resolved. The report is supposed to have one row per customer, but the query is working with combinations of customers, orders, and cases.

Instead, start with customers and ask two yes-or-no questions for each one. Let an inner query answer whether a qualifying order exists, and another answer whether an unresolved case exists. Neither question adds rows to the customer list.

Later, the analyst asks for monthly spending alongside each name. Now an intermediate result with one total per customer earns its place: give it a name, then use it in the rest of the statement. The result reads in the same order you would explain it to a teammate.

**A subquery is a query nested inside another SQL statement, and a common table expression (CTE) is a named result introduced by `WITH` that you can reference within that statement.**

## Ask the Right Question

Start by deciding what one output row represents. For this report, it represents one customer, not one payment or one case. If all you need from another table is whether a matching row exists, use `EXISTS`. If you need a value from that table, ask whether you want one value, one row, or several rows.

```mermaid
flowchart TD
    Q["What does the outer query need?"]
    Q --> E["A yes or no answer: EXISTS"]
    Q --> S["One value: scalar subquery"]
    Q --> F["Rows to work with: FROM subquery"]
    Q --> C["A named intermediate result: WITH"]
```

1. **What does the outer query need?** Decide what the surrounding query will consume before choosing a form. The surrounding query is the *outer query*.
2. **A yes or no answer: EXISTS** tests whether the inner query has at least one result row. Use `NOT EXISTS` to ask whether it has none.
3. **One value: scalar subquery** supplies a value where you could otherwise put a number, a date, or another expression.
4. **Rows to work with: FROM subquery** treats the inner result as a table for the outer query. This is also called a *derived table*.
5. **A named intermediate result: WITH** lets you define a result separately and refer to it by name in the statement. A CTE and a derived table can express the same intermediate calculation.

Use this PostgreSQL schema and sample data throughout. `paid_on` records a calendar date, and a missing date means the order has not been paid. An unresolved case has no `resolved_on` date. The nullable `customer_id` on a support case allows an intake case to exist before someone links it to a customer.

```sql
CREATE TABLE customers (
    id bigint PRIMARY KEY,
    name text NOT NULL
);

CREATE TABLE orders (
    id bigint PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers (id),
    paid_on date,
    total_cents bigint NOT NULL CHECK (total_cents >= 0)
);

CREATE TABLE support_cases (
    id bigint PRIMARY KEY,
    customer_id bigint REFERENCES customers (id),
    resolved_on date
);

INSERT INTO customers (id, name) VALUES
    (1, 'Ada'), (2, 'Ben'), (3, 'Cora'), (4, 'Dina');

INSERT INTO orders (id, customer_id, paid_on, total_cents) VALUES
    (101, 1, DATE '2026-11-03', 6000),
    (102, 1, DATE '2026-11-10', 4000),
    (103, 2, DATE '2026-11-07', 12000),
    (104, 3, DATE '2026-11-12', 8000),
    (105, 3, DATE '2026-10-31', 5000),
    (106, 4, NULL, 9000);

INSERT INTO support_cases (id, customer_id, resolved_on) VALUES
    (201, 2, NULL),
    (202, 3, DATE '2026-11-13'),
    (203, NULL, NULL);
```

Here is the original report for November 2026. It uses a *half-open interval*: November 1 is included, and December 1 is excluded. This makes adjacent reporting windows meet without sharing a date.

```sql
SELECT customer.id, customer.name
FROM customers AS customer
WHERE EXISTS (
    SELECT 1
    FROM orders AS paid_order
    WHERE paid_order.customer_id = customer.id -- Ties the test to this customer.
      AND paid_order.paid_on >= DATE '2026-11-01'
      AND paid_order.paid_on < DATE '2026-12-01'
)
AND NOT EXISTS (
    SELECT 1
    FROM support_cases AS support_case
    WHERE support_case.customer_id = customer.id
      AND support_case.resolved_on IS NULL
)
ORDER BY customer.id;
```

The result is Ada and Cora, in that order. Ada’s two orders make the first test true, but the outer query still emits her once. Ben has an unresolved case. Cora has a case, but it is resolved. Dina has no paid order. The unassigned case does not match any customer.

Each inner query is *correlated*: it refers to a column from its surrounding query, here `customer.id`. That defines what the result means for each customer. It does not tell PostgreSQL to execute the inner query as a separate scan for every customer. Also, `SELECT 1` is a convention for a plain existence test: the result value is unimportant because `EXISTS` checks whether there is a result row.

**Key points**
- Choose what one output row represents before writing the query.
- Use `EXISTS` and `NOT EXISTS` for presence and absence without multiplying outer rows.
- A correlated subquery refers to the outer query; correlation does not dictate the execution strategy.

## Name the Calculation

The analyst now wants a different report: list eligible customers who spent more than the average among all customers who paid in November. Customers with unresolved cases still count toward the average, but they must not appear in the output. A CTE makes that distinction visible: build the spending totals, calculate the benchmark from all those totals, then filter the output.

```mermaid
flowchart TD
    O["November paid orders"] --> T["monthly_spend: one row per customer"]
    T --> A["Scalar average: all monthly totals"]
    T --> R["Final report"]
    A --> R
    U["Unresolved support cases"] --> R
```

1. **November paid orders** supplies the payments in the reporting window. Unpaid orders and October payments do not enter the calculation.
2. **monthly_spend: one row per customer** groups those payments by customer and sums their amounts. Customers without a November payment have no row here.
3. **Scalar average: all monthly totals** reads `monthly_spend` and produces one value. It includes Ben because no support-case filter has been applied to the totals.
4. **Final report** takes candidate rows from `monthly_spend` and compares each total with the **Scalar average: all monthly totals**.
5. **Unresolved support cases** also feeds the **Final report**: an unresolved case removes the matching customer from the output without changing the benchmark.

```sql
WITH monthly_spend AS (
    SELECT paid_order.customer_id,
           SUM(paid_order.total_cents) AS paid_cents
    FROM orders AS paid_order
    WHERE paid_order.paid_on >= DATE '2026-11-01'
      AND paid_order.paid_on < DATE '2026-12-01'
    GROUP BY paid_order.customer_id
)
SELECT customer.id, customer.name, spend.paid_cents
FROM monthly_spend AS spend
JOIN customers AS customer ON customer.id = spend.customer_id
WHERE spend.paid_cents > (
    SELECT AVG(benchmark.paid_cents)
    FROM monthly_spend AS benchmark -- The benchmark includes every paying customer.
)
AND NOT EXISTS (
    SELECT 1
    FROM support_cases AS support_case
    WHERE support_case.customer_id = customer.id
      AND support_case.resolved_on IS NULL
)
ORDER BY customer.id;
```

Ada spent 10,000 cents, Ben 12,000, and Cora 8,000. Their average is 10,000. Ada is exactly at the average, so `>` excludes her. Ben is above the average but has an unresolved case. The report is empty, and that is the correct answer. If you filter out Ben before computing the benchmark, the average becomes 9,000 and Ada appears. Where you put the filter changes the question.

The parenthesized `SELECT AVG(...)` is a *scalar subquery*: it returns one column and, because it aggregates without `GROUP BY`, exactly one row. If there are no input rows, `AVG` returns `NULL`, not zero. More generally, a scalar subquery that returns no rows supplies `NULL`; one that returns more than one row causes an error. This particular average also has no outer reference, so it is *uncorrelated*: its value does not depend on the candidate customer.

If you need an intermediate result only once, a `FROM` subquery may be easier to read. For example, a report that simply lists totals above a fixed threshold does not need to name the calculation at the top of the statement.

```sql
SELECT spend.customer_id, spend.paid_cents
FROM (
    SELECT paid_order.customer_id,
           SUM(paid_order.total_cents) AS paid_cents
    FROM orders AS paid_order
    WHERE paid_order.paid_on >= DATE '2026-11-01'
      AND paid_order.paid_on < DATE '2026-12-01'
    GROUP BY paid_order.customer_id
) AS spend -- Expose the grouped rows to the outer query.
WHERE spend.paid_cents > 9000
ORDER BY spend.customer_id;
```

This returns customer IDs 1 and 2. It answers only the spending question; it does not check support cases. Read `GROUP BY` as a promise about what a row means: from `spend` onward, one row represents one paying customer, not one order. When you give a result a name, that promise is more useful than the name itself.

**Key points**
- Give a calculation a CTE name when it clarifies the business rule or is referenced more than once.
- Decide which rows contribute to a benchmark separately from which rows appear in the report.
- A scalar subquery must return one column and at most one row.

## Under the Hood

Sending `SELECT … WHERE EXISTS (…)` to PostgreSQL does not send a loop. It sends a statement describing a result. The server builds an internal representation, chooses operations for producing the result, and runs those operations. The written order of the SQL is for expressing the question; the chosen order of work is in the *execution plan*.

```mermaid
sequenceDiagram
    participant C as Client
    participant B as PostgreSQL backend
    participant P as Parser
    participant A as Analyzer and rewriter
    participant L as Planner
    participant E as Executor
    C->>B: Send SQL
    B->>P: Parse SQL
    P-->>B: Return raw parse tree
    B->>A: Analyze and rewrite
    A-->>B: Return rewritten query tree
    B->>L: Plan rewritten query
    L-->>B: Return execution plan
    B->>E: Run execution plan
    loop For each result row
        E->>B: Deliver row to result receiver
        B-->>C: Send result row
    end
```

1. **Client** sends the SQL to the **PostgreSQL backend**. The client can be `psql` or a Java application using a database connection.
2. The backend calls **Parser**, which checks the SQL grammar and returns a raw parse tree. The tree records which `SELECT` belongs inside `EXISTS`, but table and column names are not yet resolved.
3. The backend invokes **Analyzer and rewriter**. Analysis resolves names and types, including the inner reference to the outer `customer.id`. Rewriting then applies any applicable rules.
4. The backend gives the rewritten query to **Planner**, which uses estimated row counts and costs to choose a plan. It does not run candidate scans to see which plan is fastest.
5. The backend runs the selected plan through **Executor** and sends the qualifying customer rows to **Client** in the requested order. Java does not issue the inner SQL once per customer.

On an ordinary connection, the server process handling that connection does this work. A plan that uses parallel execution can enlist worker processes for parts of it. The query itself does not start a server process for each customer or CTE. Nor does it create a PostgreSQL result at Java application startup: even if the SQL string is a constant, the server handles it when the application submits the statement. Prepared execution can reuse earlier work, but it does not cache the report rows.

For a simple `EXISTS` of the form shown here, PostgreSQL can turn the condition into a *semi join*. That operation keeps a left-side row if there is a matching right-side row. A matching right-side row is evidence, not an additional output row. PostgreSQL can similarly turn `NOT EXISTS` into an *anti join*, which keeps a left-side row only if no match exists. Both operations fit the report because the output only needs columns from `customers`.

Suppose the planner picks a hash semi join for the orders test. A *hash table* is a lookup structure keyed here by customer ID. The executor can scan the orders, apply the date conditions, and build that lookup from qualifying rows. It can then probe the lookup for each customer. Alternatively, a nested-loop strategy can check for matches as it visits outer rows, potentially using an index. The semi-join test needs only one match per outer row, but a hash plan can still read the entire qualifying input to build its lookup. “Only one match matters” is a statement about the answer, not a promise about the amount of work.

Not every subquery can turn into a join. One that remains separate can appear as a `SubPlan` in `EXPLAIN`. A correlated subplan can take the current outer value and run repeatedly. An uncorrelated scalar subquery can instead become an `InitPlan`, with a result the outer plan uses when needed. Check which shape the server selected rather than inferring it from indentation in the SQL.

For eligible CTEs, the planner also decides whether to *fold* the definition into the surrounding query or plan it separately. PostgreSQL normally folds a nonrecursive, side-effect-free `SELECT` CTE referenced once. Here, *nonrecursive* means it does not refer to itself, and *side-effect-free* excludes calls to volatile functions, which PostgreSQL treats as able to change within a statement or have side effects. Folding can let a condition from the outer query restrict the underlying scan.

The `monthly_spend` CTE is referenced twice, so PostgreSQL normally plans it separately. At execution time it can hold produced rows in a *tuplestore*, a server-side row store that can spill to temporary files. Each `CTE Scan` reads from the shared result using its own position. The average needs all the totals, while the report reads those same totals as candidates. This avoids recomputing the grouping for each reference, but it costs memory and possibly temporary I/O. The CTE name is a means of referring to the result; it is not a table added to the schema.

### See It Yourself

After loading the sample data, run this in `psql`. `EXPLAIN` shows the plan without running the query. Adding `ANALYZE` executes it and reports actual work, while `BUFFERS` shows buffer activity, including temporary blocks if used. `TIMING OFF` skips per-node timing while retaining row and loop counts.

```sql
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT customer.id
FROM customers AS customer
WHERE EXISTS (
    SELECT 1
    FROM orders AS paid_order
    WHERE paid_order.customer_id = customer.id
      AND paid_order.paid_on >= DATE '2026-11-01'
      AND paid_order.paid_on < DATE '2026-12-01'
)
AND NOT EXISTS (
    SELECT 1
    FROM support_cases AS support_case
    WHERE support_case.customer_id = customer.id
      AND support_case.resolved_on IS NULL
);
```

Look for how the plan implements each existence test. A join with a deduplicated inner input can also implement an existence check; do not require the words `Semi Join` to appear. Where a node reports multiple `loops`, its actual row count is an average per loop, not the total across all calls. Then prefix the spending report’s `WITH` with the same `EXPLAIN` clause and look for the CTE producer and its scans. Use the sample to learn to read the shape, not to predict latency on your production data.

**Key points**
- Correlation describes a dependency; the planner decides how to execute it.
- A semi join keeps rows with a match; an anti join keeps rows without one.
- A separately planned CTE can share work, but storing and scanning its result has a cost.
- Use `EXPLAIN` for plan shape and `EXPLAIN ANALYZE` for observed rows and loops.

## Avoid the Production Traps

Two things can go wrong independently: the SQL can answer the wrong question, or it can answer the right question too expensively. Start with correctness. SQL uses *three-valued logic*: a predicate can be true, false, or unknown. `WHERE` keeps only true. Comparisons to `NULL` with `=` or `<>` are unknown, which makes an unassigned case more consequential than it looks.

```mermaid
flowchart TD
    B["Ben matches an unresolved case"] --> D["NOT IN is false"]
    A["Ada has no matching case"] --> N["Unassigned case supplies NULL"]
    N --> U["NOT IN is unknown"]
    D --> X["WHERE drops the row"]
    U --> X
    A --> E["NOT EXISTS finds no match"]
    E --> K["WHERE keeps Ada"]
```

1. **Ben matches an unresolved case**, so **NOT IN is false**: his ID is present in the list of unresolved case customer IDs.
2. **Ada has no matching case**, but **Unassigned case supplies NULL** to that same list. Comparing her ID with the missing value cannot establish that she differs from every item.
3. Therefore, **NOT IN is unknown** for Ada. A true equality would make `NOT IN` false, but here there is no true equality to settle the predicate.
4. **WHERE drops the row** in both cases. Ben’s predicate is false, and Ada’s is unknown; neither passes.
5. With the other form, **NOT EXISTS finds no match** for Ada. The unassigned case does not satisfy the inner equality, so **WHERE keeps Ada**.

Here is the wrong query for “show customers with no unresolved case.” On the sample data it returns no rows. Cora and Dina disappear for the same reason as Ada.

```sql
SELECT customer.id, customer.name
FROM customers AS customer
WHERE customer.id NOT IN (
    SELECT support_case.customer_id -- A NULL here can exclude nonmatching customers.
    FROM support_cases AS support_case
    WHERE support_case.resolved_on IS NULL
)
ORDER BY customer.id;
```

Write the rule directly as the absence of a matching row. This standalone support filter returns Ada, Cora, and Dina. It does not yet require a paid order.

```sql
SELECT customer.id, customer.name
FROM customers AS customer
WHERE NOT EXISTS (
    SELECT 1
    FROM support_cases AS support_case
    WHERE support_case.customer_id = customer.id -- Only a true match counts.
      AND support_case.resolved_on IS NULL
)
ORDER BY customer.id;
```

### Treat Repeated Work as a Measurement Problem

A per-customer calculation can be cheap when you request ten customers and expensive when the reporting job requests every customer. For example, this scalar subquery correctly computes each customer’s November spend, returning zero for customers with no payments. The trap is choosing it for a large, unfiltered report without checking how often the inner scan runs.

```sql
SELECT customer.id,
       COALESCE((
           SELECT SUM(paid_order.total_cents)
           FROM orders AS paid_order
           WHERE paid_order.customer_id = customer.id -- Can drive repeated lookups.
             AND paid_order.paid_on >= DATE '2026-11-01'
             AND paid_order.paid_on < DATE '2026-12-01'
       ), 0) AS paid_cents
FROM customers AS customer
ORDER BY customer.id;
```

For an all-customer report, compare it with grouping November orders once and joining the totals back. The `LEFT JOIN` retains customers even when no grouped row matches, and `COALESCE` substitutes zero for the missing total. Both variants return the same four customer IDs and totals on the fixture.

```sql
WITH monthly_spend AS (
    SELECT paid_order.customer_id,
           SUM(paid_order.total_cents) AS paid_cents
    FROM orders AS paid_order
    WHERE paid_order.paid_on >= DATE '2026-11-01'
      AND paid_order.paid_on < DATE '2026-12-01'
    GROUP BY paid_order.customer_id
)
SELECT customer.id, COALESCE(spend.paid_cents, 0) AS paid_cents
FROM customers AS customer
LEFT JOIN monthly_spend AS spend -- No payment still means one customer row.
    ON spend.customer_id = customer.id
ORDER BY customer.id;
```

Grouping a whole reporting month is not automatically the right choice for a screen that shows one customer. A focused lookup can read far fewer orders. Compare the plans with the same filters and representative data. Under load, repeated probes can turn into repeated page reads, while a large grouping or shared CTE result can spill to disk. Either can keep a database connection busy long enough for other requests to wait for one. Fixing that starts with finding the expensive operation, not swapping syntax on sight.

**Key points**
- Use `NOT EXISTS` for absence when the tested column can contain `NULL`.
- Test your report with missing values, duplicate matches, and customers with no related rows.
- Compare repeated lookups with a grouped join at the customer counts you actually serve.

## What Subqueries and CTEs Are NOT

Similar-looking SQL can make different promises. Three shortcuts cause trouble in reviews: treating a CTE as permanent storage, treating existence as a count, and treating written order as execution order.

```mermaid
flowchart TD
    R["Review the claim"]
    R --> T["CTE scope: one statement"]
    R --> E["EXISTS result: true or false"]
    R --> P["Execution order: chosen plan"]
```

1. **Review the claim** means checking what the construct guarantees, rather than what happened with a small fixture.
2. **CTE scope: one statement** means that the name goes away at the statement boundary, even if the executor stored rows temporarily.
3. **EXISTS result: true or false** means one match and twenty matches answer the same existence question. A count is a different request.
4. **Execution order: chosen plan** means the server may combine or rearrange operations while preserving the result. The position of a CTE in the text is not an execution schedule.

### A CTE Is Not a Temporary Table

A CTE cannot be queried by a later statement on the same connection. If a second report needs the same definition, it must define it again or use a database object designed to be shared. For example, a temporary table can survive multiple statements on one connection:

```sql
CREATE TEMP TABLE november_paid_customers AS
SELECT DISTINCT customer_id
FROM orders
WHERE paid_on >= DATE '2026-11-01'
  AND paid_on < DATE '2026-12-01';

SELECT customer_id
FROM november_paid_customers
ORDER BY customer_id;

DROP TABLE november_paid_customers;
```

This creates and drops a real database object. Its rows reflect when you populated it, not changes that occur afterward. In a Java application with a connection pool, session-local state also means you cannot assume the next operation will get the same database connection. If your need is one report and one statement, a CTE avoids that lifecycle.

### An Existence Test Is Not a Count

Writing `COUNT(*) > 0` answers whether at least one row exists, but it requests an aggregate count before the comparison. For a yes-or-no question, ask for existence directly. If the business asks for the number of paid orders, use the count and return it; do not replace it with `EXISTS`.

```sql
SELECT COUNT(*) > 0 AS has_paid_order -- Requests a count for a yes-or-no answer.
FROM orders
WHERE customer_id = 1
  AND paid_on >= DATE '2026-11-01'
  AND paid_on < DATE '2026-12-01';

SELECT EXISTS (
    SELECT 1
    FROM orders
    WHERE customer_id = 1
      AND paid_on >= DATE '2026-11-01'
      AND paid_on < DATE '2026-12-01'
) AS has_paid_order; -- One matching row is enough.
```

Both expressions are true for Ada. The difference is not the result here; it is what work each statement asks the database to do.

### `WITH` Is Not an Execution Schedule

For an eligible CTE, `MATERIALIZED` prevents folding into the outer query. `NOT MATERIALIZED` can allow joint optimization even when there are multiple references, at the possible cost of repeating the calculation. These are ways to change the planner’s options, not general performance settings.

```sql
EXPLAIN
WITH paid_orders AS MATERIALIZED (
    SELECT customer_id
    FROM orders
    WHERE paid_on >= DATE '2026-11-01'
      AND paid_on < DATE '2026-12-01'
)
SELECT customer_id
FROM paid_orders
WHERE customer_id = 1; -- The outer filter cannot fold into this CTE.
```

Compare this plan with the same statement without `MATERIALIZED`. In the ordinary single-reference form, the customer condition can be planned together with the date range on `orders`. Keep the default unless a measured plan gives you a reason to change it.

**Key points**
- A CTE name exists only inside its statement, even when its rows are stored for execution.
- Ask for existence when you need a boolean and count when you need a number.
- Treat materialization choices as measured changes to a plan, not as defaults for style.

## Putting It All Together

Put the original report in Java as one parameterized statement. Keep the reporting window as input, the presence and absence rules in SQL, and the returned row shape in a Java type. A parameterized statement sends dates as values rather than building SQL by concatenating strings.

```mermaid
flowchart LR
    J["Java validates the date window"] --> B["Bind the two dates"]
    B --> Q["PostgreSQL runs one query"]
    Q --> F["Filter customer rows by existence"]
    F --> R["Map rows to EligibleCustomer"]
```

1. **Java validates the date window** so a missing or backwards range cannot quietly become an empty report.
2. **Bind the two dates** fills the placeholders in order: the inclusive start, then the exclusive end.
3. **PostgreSQL runs one query**. The Java application does not submit one statement per customer.
4. **Filter customer rows by existence** applies the paid-order test and the unresolved-case test without adding extra customer rows.
5. **Map rows to EligibleCustomer** reads the ID and name from each result row in the order requested by SQL.

```java
package com.example.reporting;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import javax.sql.DataSource;
import org.springframework.jdbc.core.JdbcTemplate;

public final class CustomerEligibilityReport {

    private static final String SQL = """
            SELECT customer.id, customer.name
            FROM customers AS customer
            WHERE EXISTS (
                SELECT 1
                FROM orders AS paid_order
                WHERE paid_order.customer_id = customer.id
                  AND paid_order.paid_on >= ?
                  AND paid_order.paid_on < ?
            )
            AND NOT EXISTS (
                SELECT 1
                FROM support_cases AS support_case
                WHERE support_case.customer_id = customer.id
                  AND support_case.resolved_on IS NULL
            )
            ORDER BY customer.id
            """;

    private final JdbcTemplate jdbc;

    public CustomerEligibilityReport(DataSource dataSource) {
        this.jdbc = new JdbcTemplate(dataSource);
    }

    public List<EligibleCustomer> find(LocalDate fromInclusive, LocalDate toExclusive) {
        Objects.requireNonNull(fromInclusive, "fromInclusive");
        Objects.requireNonNull(toExclusive, "toExclusive");
        if (!fromInclusive.isBefore(toExclusive)) {
            throw new IllegalArgumentException("Start date must precede end date");
        }

        return jdbc.query(SQL, statement -> {
            statement.setObject(1, fromInclusive);
            statement.setObject(2, toExclusive); // First date outside the report window.
        }, resultSet -> {
            var customers = new ArrayList<EligibleCustomer>();
            while (resultSet.next()) {
                customers.add(new EligibleCustomer(
                        resultSet.getLong("id"), resultSet.getString("name")));
            }
            return List.copyOf(customers);
        });
    }

    public record EligibleCustomer(long id, String name) {}
}
```

`DataSource` is the Java SE interface for obtaining a database connection; its package is `javax.sql`, not a Jakarta EE package. `JdbcTemplate` takes care of statement and connection resource handling. The only loop here maps the returned rows. An empty result is an empty list, not an exception.

Verify the November call against the fixture: expect Ada and Cora, each once. Add a paid order on December 1 for Dina and check that November still excludes her; December should now include her. Leave the unassigned unresolved case in place so the fixture catches a switch from `NOT EXISTS` to unsafe `NOT IN`. For the spending report, keep the empty November result as a test that the support filter did not move into the benchmark.

This method collects the whole report into memory. That is a reasonable contract for a bounded result; do not use it unchanged for an unlimited export. More broadly, add a CTE when the query gains a calculation worth naming, not just because the SQL grows longer. The original report needs two existence tests. The spending report needs a named set of totals. Let the question determine the shape.

**Key points**
- Bind reporting boundaries as values and test both ends of the interval.
- Keep set-based filtering in the database and map only the rows the caller needs.
- Use tests to protect what the query means and execution plans to verify what it costs.
