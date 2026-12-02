# JSON Columns

Checkout stores each payment attempt in PostgreSQL. The support team can look up an attempt by ID and see its amount and status, but it has to open a separate log to find why the payment provider declined it. That works for one ticket. It doesn't work when support needs to find all declines with the same reason in the last hour.

The first fix is a text column containing JSON, a format for representing objects, arrays, and scalar values such as strings and numbers. It preserves the provider's response, but a search for `"risk_review"` can match a note as easily as it matches the decline reason. The query is searching characters, not asking a question about a field.

The next fix is to put every provider field in its own column. That gives the database a clear structure, but now a provider adding a diagnostic field means changing the table and coordinating deployments. Most of those fields are useful for an investigation, not for the ordinary checkout path.

A better split keeps the attempt ID, amount, currency, status, and recording time in ordinary columns. It places provider-specific diagnostics in one structured value. Support can ask an exact question about a diagnostic field, and checkout keeps the same schema when the provider adds an unrelated field.

**A JSON column stores a structured JSON value that the database can validate and query by field or array element without requiring a separate table column for each key.**

## Decide What Belongs in JSON

A payment attempt has two kinds of data. The first is the contract the rest of the application depends on: an amount is a number, a status comes from a known set, and an attempt ID identifies one row. The second is context that makes an individual attempt easier to explain: a provider request ID, a decline reason, or a list of diagnostic checks. Keep the first kind relational, meaning it uses named, typed columns and database constraints. Store the second kind in JSON when its shape genuinely varies.

PostgreSQL offers two JSON types. `json` validates the input and keeps its original text, including whitespace, object-key order, and duplicate keys. `jsonb` parses the input into a binary representation, does not preserve whitespace or object-key order, and keeps only the last value for a duplicate object key. Both support field extraction. Use `jsonb` for this lesson because support needs to search the contents and may need an index. If a signature or audit requirement depends on the exact bytes received, preserve those bytes separately; neither reconstructed JSON nor an application string is a substitute for the original bytes.

```mermaid
flowchart TD
    A["Incoming field"] --> B["Stable business fact?"]
    B -->|Yes| C["Typed column"]
    B -->|No| D["Query provider context?"]
    D -->|Yes| E["JSONB metadata"]
    D -->|No| F["Omit or archive separately"]
```
1. **Incoming field** is a candidate for storage, not an instruction to retain everything the provider sends.
2. **Stable business fact?** asks whether application rules or other tables depend on the value. If yes, use a **Typed column** so the database can enforce its type and constraints directly.
3. If no, **Query provider context?** asks whether support or another reader needs this field alongside the attempt. If yes, put it in **JSONB metadata** so a query can address it without searching raw text.
4. If no, **Omit or archive separately** means not burdening the checkout table with data it doesn't serve. Archive it only if there is a separate retention requirement.

The metadata in this lesson is an application-owned object. It is not an unrestricted copy of a provider response. A decline might have this shape:

```json
{
  "provider": {
    "requestId": "req_8f3",
    "reason": "risk_review",
    "checks": ["velocity", "address"]
  }
}
```

An approved attempt can have a request ID without a reason or checks. Those are optional details. The table still gives both attempts the same required fields, and it rejects malformed metadata at the boundaries the application cares about:

```sql
CREATE TABLE payment_attempt (
    attempt_id uuid PRIMARY KEY,
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    status text NOT NULL CHECK (status IN ('APPROVED', 'DECLINED')),
    recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    CONSTRAINT payment_attempt_metadata_object
        CHECK (jsonb_typeof(metadata) = 'object'),
    CONSTRAINT payment_attempt_provider_object
        CHECK (
            NOT (metadata ? 'provider')
            OR jsonb_typeof(metadata -> 'provider') = 'object'
        ),
    CONSTRAINT payment_attempt_provider_reason_string
        CHECK (
            NOT ((metadata -> 'provider') ? 'reason')
            OR jsonb_typeof(metadata #> '{provider,reason}') = 'string'
        )
);
```

`amount_minor` stores the amount in the currency's smallest unit, such as `2499` cents for USD 24.99. The currency check verifies the shape of the code, not that it is an assigned currency. `recorded_at` is the database recording time: its default uses the start time of the current transaction. If provider occurrence time matters, give that timestamp its own meaning and column.

An operator is a symbol that performs an operation on values. Here, `?` tests whether a key exists at the current object level, `->` extracts a field as JSON, and `#>` extracts a nested value as JSON using a path, an ordered list of keys. `jsonb_typeof` inspects the resulting JSON value. Together, the checks say that the metadata must be an object, `provider` must be an object if present, and `reason` must be a JSON string if present. They do not require a reason for every decline. PostgreSQL accepts a `CHECK` result of true or SQL `NULL` and rejects false; when `provider` is absent, the reason check can evaluate to SQL `NULL`, which is intentional here.

**Key points**
- Keep stable business facts in typed columns; put variable diagnostic context in JSON.
- Use `jsonb` for structural queries, not for preserving an original payload byte for byte.
- Validate the JSON shape your application depends on without freezing every optional field.

## Write and Query Payment Metadata

There are two ways to ask a useful question about the example. **Extraction** reads a value at a path and lets you compare it with a scalar, such as the text `risk_review`. **Containment** asks whether one JSON value includes another JSON structure. Use extraction when you want one field as a value; use containment when the shape of the match is part of the question.

```mermaid
flowchart LR
    A["Support question"] --> B["One field value"]
    A --> C["Required JSON shape"]
    B --> D["Extract text with #>>"]
    C --> E["Test containment with @>"]
    D --> F["Matching attempt IDs"]
    E --> F
```
1. **Support question** starts with what someone needs to know, such as which declines were marked for risk review.
2. **One field value** takes the **Extract text with #>>** route. PostgreSQL navigates the path, returns the value as SQL text, and compares it with the supplied reason.
3. **Required JSON shape** takes the **Test containment with @>** route. PostgreSQL checks that the left-hand value includes the nested object or array elements described on the right.
4. Both routes can return **Matching attempt IDs** without sending full metadata values to Java. They are different predicates, however, and do not necessarily use the same index.

Use `#>>` to extract a nested value as SQL text. Use `@>` when the query needs to match a structure, such as a provider that reported both the reason `risk_review` and the `velocity` check:

```sql
-- Wrong: this can match a request ID, a note, or another field.
SELECT attempt_id
FROM payment_attempt
WHERE metadata::text LIKE '%risk_review%';

-- Right: compare one named field and constrain the relational status.
SELECT attempt_id
FROM payment_attempt
WHERE status = 'DECLINED'
  AND metadata #>> '{provider,reason}' = 'risk_review';

-- Right for a shape match: require the reason and a check.
SELECT attempt_id
FROM payment_attempt
WHERE status = 'DECLINED'
  AND metadata @> '{
    "provider": {"reason": "risk_review", "checks": ["velocity"]}
  }'::jsonb;
```

For `jsonb` containment, the right-hand object can omit keys that exist on the left, and a contained array need not have the same order or length. The third query matches the example even though it also contains `address`. Do not use containment to ask which check ran first or how many times it ran. Also keep JSON types straight: `{"score":7}` and `{"score":"7"}` are different structural predicates even though extracting each score as text yields `7`.

In Java, use a Jackson `ObjectNode`, a mutable JSON object, to build the metadata you intend to keep. This example uses the Spring Boot JDBC starter and the PostgreSQL JDBC driver. Its configuration reads connection settings from the environment:

```yaml
spring:
  datasource:
    url: ${PAYMENTS_DB_URL}
    username: ${PAYMENTS_DB_USER}
    password: ${PAYMENTS_DB_PASSWORD}
```

A `JdbcClient` is Spring's fluent interface for parameterized SQL. The repository receives it through constructor injection. It writes a serialized object as a bound parameter, and the SQL explicitly casts that parameter to `jsonb`. Keeping the cast in SQL makes the boundary between the Java string and the PostgreSQL type visible. `Instant` represents an instant on the timeline; the query binds it as a UTC `OffsetDateTime` for comparison with `timestamptz`.

```java
package com.example.payments;

import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

@Repository
public class PaymentAttemptRepository {
    private final JdbcClient jdbc;

    public PaymentAttemptRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void recordDecline(
            UUID attemptId,
            long amountMinor,
            String currency,
            String requestId,
            String reason,
            List<String> checks) {
        ObjectNode metadata = JsonNodeFactory.instance.objectNode();
        ObjectNode provider = metadata.putObject("provider");
        provider.put("requestId", requestId);
        provider.put("reason", reason);
        var checkNames = provider.putArray("checks");
        checks.forEach(checkNames::add);

        jdbc.sql("""
                INSERT INTO payment_attempt
                    (attempt_id, amount_minor, currency, status, metadata)
                VALUES
                    (:attemptId, :amountMinor, :currency, 'DECLINED',
                     CAST(:metadata AS jsonb))
                """)
                .param("attemptId", attemptId)
                .param("amountMinor", amountMinor)
                .param("currency", currency)
                .param("metadata", metadata.toString())
                .update();
    }

    public List<UUID> findRecentDeclines(
            String reason, Instant since, int limit) {
        if (limit < 1 || limit > 100) {
            throw new IllegalArgumentException("limit must be between 1 and 100");
        }

        return jdbc.sql("""
                SELECT attempt_id
                FROM payment_attempt
                WHERE status = 'DECLINED'
                  AND metadata #>> '{provider,reason}' = :reason
                  AND recorded_at >= :since
                ORDER BY recorded_at DESC, attempt_id DESC
                LIMIT :limit
                """)
                .param("reason", reason)
                .param("since", since.atOffset(ZoneOffset.UTC))
                .param("limit", limit)
                .query(UUID.class)
                .list();
    }
}
```

The JSON tree handles escaping values like a request ID that contains a quote. Parameter binding keeps the JSON and search reason separate from the SQL text. The fixed path is part of the query contract; users supply a reason, not a path expression. The time bound limits the search's scope, the row limit caps the response size, and the attempt ID breaks ties between rows recorded at the same time.

**Key points**
- Use `#>>` for a nested text comparison and `@>` for structural containment.
- Build JSON with a JSON library and send it as a bound SQL parameter.
- Select the fields the caller needs instead of reading entire documents to filter them in Java.

## Under the Hood

At startup, Spring Boot configures a `DataSource`, the JDBC interface for obtaining database connections. Boot can configure a `JdbcClient` when there is a suitable JDBC template; in the usual single-data-source setup, the repository gets that client when Spring creates the bean. Spring does not parse the repository's SQL text blocks or precompute their JSON predicates at startup. The table and constraints are PostgreSQL schema objects and must exist before the repository runs its statements.

The application and PostgreSQL do different work at runtime. The application thread builds the JSON string and waits for its JDBC call. A PostgreSQL **backend** is the server process that handles the database connection; it parses and executes the SQL for that connection. A pooled connection can serve many application calls over its lifetime, but it does not make this JDBC call asynchronous. If Spring has already bound a connection to the current transaction, the JDBC infrastructure can reuse that connection rather than acquiring a separate one for the statement.

```mermaid
sequenceDiagram
    participant R as Repo
    participant J as JdbcClient
    participant D as JDBC driver
    participant P as PostgreSQL
    participant T as Table and indexes
    R->>J: Insert SQL and bound JSON
    J->>D: Prepare, bind, execute
    D->>P: Send SQL and values
    Note over P: Evaluate row CHECK constraints
    P->>T: Insert heap tuple and maintain indexes
    P-->>D: Return update count
    D-->>J: Return update count
    J-->>R: Finish update
    R->>J: Query SQL and bound reason
    J->>D: Prepare, bind, execute
    D->>P: Send SQL and values
    P->>T: Read chosen access path
    T-->>P: Return candidate rows
    P-->>D: Return matching IDs
    D-->>J: Expose result rows
    J-->>R: Return UUID list
```
1. **Repo** builds the Jackson tree and serializes it. It gives **JdbcClient** the insert statement and named values when `recordDecline` runs.
2. **JdbcClient** uses Spring's named-parameter JDBC infrastructure to turn names into positional placeholders and bind values. It calls the **JDBC driver** through a `PreparedStatement`, the JDBC interface for a statement with separately bound values.
3. The **JDBC driver** sends the statement and values to **PostgreSQL**. The PostgreSQL server, not Jackson or Spring, interprets the `CAST` and constructs the `jsonb` value.
4. The **PostgreSQL** executor evaluates the row's `CHECK` constraints, inserts the row into the table, and maintains the applicable indexes. A completed statement does not mean an enclosing transaction has committed.
5. **PostgreSQL** reports the update count to the **JDBC driver**. The driver returns the count to **JdbcClient**, which finishes the update in **Repo**. The method does not need to return the count to its caller.
6. **Repo** later calls **JdbcClient** with the search SQL and bound values, including the reason. **JdbcClient** again uses the **JDBC driver** to prepare, bind, and execute; the driver sends the request to **PostgreSQL**.
7. **PostgreSQL** uses the plan for the statement to choose how to access **Table and indexes**. They supply candidate rows. PostgreSQL applies any remaining conditions and returns the matching IDs in the requested order, up to the limit.
8. The **JDBC driver** exposes those IDs through a JDBC `ResultSet`, the interface for reading returned rows. **JdbcClient** maps them to `UUID` values and returns a list to **Repo**.

The conversion on the write path is not a text copy. PostgreSQL's `jsonb_in` input function reads the JSON text and builds a structured value. Its representation uses containers for objects and arrays, with entry metadata and stored values. PostgreSQL can navigate those entries without parsing the original JSON text again on each query. It discards insignificant whitespace and resolves duplicate keys during construction. That work costs CPU at write time; it makes later reads operate on a representation built for structure rather than presentation.

On a read, the PostgreSQL planner chooses an **access path**, a way to locate the rows for a statement. With a sequential scan, PostgreSQL walks the table and evaluates the conditions against rows it examines. For `metadata #>> '{provider,reason}'`, the operator invokes the `jsonb_extract_path_text` function. It navigates to `provider`, then `reason`, and returns text or SQL `NULL` when the path has no matching value. With a suitable expression index, PostgreSQL can instead look up a stored result of that expression. With a suitable containment index, it can look up evidence of the required JSON structure, then verify candidates as needed. The query's operators, estimated match count, and available indexes determine which path is useful.

A successful insertion also has a storage cost beyond keeping the JSON value. PostgreSQL writes changes to its write-ahead log, abbreviated WAL, so it can recover them after a crash. An `UPDATE` to metadata creates a new row version; it does not overwrite a JSON leaf in place. That is how PostgreSQL lets a reader see the row version appropriate to its statement or transaction. It also means a one-field edit can require reconstructing a large value and maintaining affected indexes.

### See It Yourself

Run the two statements on a development database after recording an example decline. The first exposes the difference between extracting a JSON value and extracting SQL text. The second shows the actual access path, row counts, and buffer activity for a read. `EXPLAIN` reports a plan; adding `ANALYZE` runs the statement to measure what actually happened. `BUFFERS` adds counts for database buffer activity.

```sql
SELECT metadata #> '{provider,reason}' AS json_value,
       metadata #>> '{provider,reason}' AS text_value
FROM payment_attempt
WHERE status = 'DECLINED'
  AND metadata #>> '{provider,reason}' = 'risk_review'
LIMIT 1;

EXPLAIN (ANALYZE, BUFFERS)
SELECT attempt_id
FROM payment_attempt
WHERE status = 'DECLINED'
  AND metadata #>> '{provider,reason}' = 'risk_review'
  AND recorded_at >= CURRENT_TIMESTAMP - INTERVAL '1 hour'
ORDER BY recorded_at DESC, attempt_id DESC
LIMIT 50;
```

The example reason appears as `"risk_review"` in the JSON value and `risk_review` in the text value. In the plan, look for the scan node and where the conditions appear. A `Filter` tests candidate rows before the plan node emits them; an `Index Cond` is applied as part of the index scan. Run the plan again after adding the expression index in the next section. A tiny development table can still favor a sequential scan, so compare on representative data rather than treating the absence of an index scan as a failure.

**Key points**
- Spring builds the client at startup; JDBC binds values and PostgreSQL processes JSON when the statement runs.
- `jsonb` stores structure, so repeated field access does not repeatedly parse the original JSON text.
- Use the actual query plan to distinguish an index lookup from a filter applied during a scan.

## Keep Queries and Writes Predictable Under Load

The support query has a specific shape: declined attempts, one reason, a lower time bound, newest first. An **expression index** stores the result of an expression rather than just the contents of a named column. A **partial index** includes only rows that meet its predicate. Combine them here so an ordinary PostgreSQL B-tree index, which keeps keys in sorted order, supports both the lookup and the requested ordering. If support also searches many different nested shapes, consider a **GIN index**, a Generalized Inverted Index that maps component entries to rows containing them.

```mermaid
flowchart TD
    A["Observed query"] --> B["Fixed path and order"]
    A --> C["Varied containment"]
    B --> D["Partial B-tree"]
    C --> E["GIN for metadata"]
    D --> F["Measure read and write cost"]
    E --> F
```
1. **Observed query** means a real statement the application runs, with its filter, ordering, and expected result size.
2. **Fixed path and order** describes the recent-declines query. A **Partial B-tree** stores the reason, recording time, and ID in useful order, and excludes approved rows.
3. **Varied containment** describes searches with different nested shapes. **GIN for metadata** can narrow candidates using entries derived from JSON, but it does not supply the time ordering.
4. Both choices lead to **Measure read and write cost**. Compare plans and latency for representative reads, then account for storage and extra work on inserts and updates before keeping either index.

```sql
-- Supports the repository's fixed path, status, and sort order.
CREATE INDEX payment_attempt_decline_reason_recent_idx
ON payment_attempt (
    (metadata #>> '{provider,reason}'),
    recorded_at DESC,
    attempt_id DESC
)
WHERE status = 'DECLINED';

-- Add only if measured containment searches justify it.
CREATE INDEX payment_attempt_metadata_gin_idx
ON payment_attempt USING gin (metadata jsonb_path_ops);
```

The first index works with the equality on the reason as its leading key, then lets PostgreSQL scan the relevant time range in the requested order. Keep the query expression aligned with the index expression. Also keep the status condition visible: the planner must be able to prove that the query only wants rows included in the partial index. The literal `status = 'DECLINED'` in the repository makes that relationship explicit.

`jsonb_path_ops` is an **operator class**, the rule set that tells PostgreSQL how to represent indexed values and which operators can use the index. It supports `@>` containment, not the `?` key-existence operator. Adding GIN does not make the repository's `#>>` equality use that GIN index. And if a containment search matches much of the table, fetching and verifying candidates can cost more than scanning it. Every extra index also increases the amount of data the write path has to maintain.

Be precise about absence before adding indexes or support filters. A missing key is different from an explicit JSON `null`. SQL `NULL` is the database's marker for a missing SQL value. Text extraction returns SQL `NULL` for both an absent field and a JSON `null` at that field, so an `IS NULL` filter on extracted text cannot distinguish them. The reason constraint prevents explicit JSON `null` at `provider.reason`; other parts of the metadata are not necessarily subject to that rule.

```sql
WITH samples(label, metadata) AS (
    VALUES ('missing', '{}'::jsonb),
           ('json-null', '{"note":null}'::jsonb),
           ('present', '{"note":"manual review"}'::jsonb)
)
SELECT label,
       metadata ? 'note' AS has_key,
       (metadata -> 'note') = 'null'::jsonb AS is_json_null,
       (metadata ->> 'note') IS NULL AS text_is_sql_null
FROM samples;
```

For `missing`, `has_key` is false, `is_json_null` is SQL `NULL`, and `text_is_sql_null` is true. For `json-null`, all three checks return true. For `present`, only `has_key` is true. Test existence at the object level that owns the key; `?` on the outer object does not search all descendants.

Writes have another trap. A support service can read metadata, add a flag in Java, and send back the whole object. If a second service added a different flag after the first read, the replacement can erase that flag. For a change that has no dependency on the previous value of the field, use a single SQL update that transforms the current row. `jsonb_set` returns a new JSON value with the specified path changed; it is not an in-place edit.

Run these as alternatives against the same starting metadata, not in sequence.

```sql
-- Wrong: this replaces the entire object and erases its other keys.
UPDATE payment_attempt
SET metadata = '{"supportReviewed":true}'::jsonb
WHERE attempt_id = '21c2abed-b105-4f93-97d4-2fc4a50bfbfa';

-- Right: change one top-level key and preserve the other keys.
UPDATE payment_attempt
SET metadata = jsonb_set(metadata, '{supportReviewed}', 'true'::jsonb, true)
WHERE attempt_id = '21c2abed-b105-4f93-97d4-2fc4a50bfbfa';
```

The final `true` permits creating the last key. For a nested path, preceding objects must already exist; `jsonb_set` will not construct them for you. PostgreSQL still coordinates changes at the row level, not per JSON key. If several workers update the same attempt, they can wait on the same row even when they change different fields. If correctness depends on what you previously read, include an expected value or version in the `WHERE` clause and check the update count instead of treating a path update as conflict detection.

Keep the metadata small and restrict it to fields you've chosen to retain. Storing a full provider response makes every accidental `SELECT *` more expensive and can expose data that support never needed. Track write latency, row growth, and WAL volume alongside search latency. A document that works well as write-once diagnostics can become expensive if several services treat it as a shared scratchpad.

**Key points**
- Match the index to the actual predicate and sort order, not merely to the fact that the column is JSON.
- Distinguish missing keys, explicit JSON `null`, and SQL `NULL` before writing absence filters.
- Update a path from the current row rather than replacing metadata from a stale copy.
- Limit document size, indexing, and update frequency to what the workload needs.

## What JSON Columns Are NOT

```mermaid
flowchart TD
    A["Changing requirement"] --> B["Business identity or rule"]
    A --> C["Independent child records"]
    A --> D["Frequent scalar lookup"]
    B --> E["Typed column and constraint"]
    C --> F["Child table"]
    D --> G["Expression index or column"]
```
1. **Changing requirement** means the metadata is acquiring consumers or rules that it did not have at first. Revisit the storage choice instead of assuming the original choice is permanent.
2. **Business identity or rule** leads to **Typed column and constraint** when a field needs the same explicit database guarantees as the rest of the attempt.
3. **Independent child records** leads to **Child table** when array elements have their own identity, writes, or readers.
4. **Frequent scalar lookup** leads to **Expression index or column**. Index the expression if the field still belongs to metadata; move it to a column if it has become part of the business contract.

### Not a Replacement for Business Constraints

A field that determines whether money can move is not incidental context. The database can enforce more rules on JSON with checks and indexes, but putting a stable amount or status deep in a document makes that contract harder to find and use. When a provider reason starts driving routing rules, decide whether to introduce a separate application-owned classification. Do not let a provider's vocabulary silently become the checkout state machine.

### Not a Child Table With Fewer Joins

The `checks` array works when support reads it as part of one diagnostic snapshot. If each check acquires an ID, a timestamp, and a worker that retries it independently, storing it inside the attempt forces those workers to update one shared parent row. A child table lets each check have its own row and reference the attempt by ID. The relevant question is which records have to be written independently, not whether the API returns nested JSON.

### Not a Search Index

A `jsonb` column gives PostgreSQL a value it understands, not a fast access path for every predicate. A GIN index for containment is not an ordered lookup for the latest decline by reason. For that query, the partial B-tree serves a different purpose. If a new search is slow, write down its exact filter and sort, inspect the plan, and only then decide whether to add an index, promote a column, or accept a scan for a rare operation.

**Key points**
- Promote fields that become business facts rather than hiding their rules in metadata.
- Use a child table for records with independent identity or write patterns.
- Treat the JSON representation and the query's access path as separate design decisions.

## Putting It All Together

The checkout team can now record a decline without inventing a new table column for every provider detail. Support can search by `provider.reason` and get only attempt IDs, newest first. The database still protects amount and status as ordinary business fields and rejects a reason with the wrong JSON type. The result is flexibility at the boundary, not an untyped checkout model.

```mermaid
flowchart LR
    A["Checkout decline"] --> B["Typed facts and selected JSON"]
    B --> C["Validated attempt row"]
    C --> D["Bound support query"]
    D --> E["Recent matching IDs"]
    E --> F["Review plan and write cost"]
```
1. **Checkout decline** supplies a known attempt identity, amount, currency, and provider diagnostics.
2. **Typed facts and selected JSON** splits stable application data from optional context, using an explicit set of provider fields.
3. **Validated attempt row** is the row accepted by PostgreSQL after parsing the JSON and checking the relational and JSON constraints.
4. **Bound support query** supplies the reason, time bound, and limit as values. Its SQL names the path and required status.
5. **Recent matching IDs** come back in descending recording-time order with a deterministic ID tie-breaker. Support can fetch a full attempt separately when it opens one.
6. **Review plan and write cost** checks that the real query behaves well at realistic data volumes without making checkout writes unnecessarily expensive.

Use a small regression check whenever you change a path or a constraint. This example gives two rows similar text but different structures. The exact field comparison should return only the first ID. Run the check in a development database; the transaction rolls back the test rows.

```sql
BEGIN;

INSERT INTO payment_attempt
    (attempt_id, amount_minor, currency, status, metadata)
VALUES
    ('21c2abed-b105-4f93-97d4-2fc4a50bfbfa', 2499, 'USD', 'DECLINED',
     '{"provider":{"reason":"risk_review","checks":["velocity"]}}'),
    ('bbfe49dd-1e54-4ac4-aa5e-abaa735b5fec', 2499, 'USD', 'DECLINED',
     '{"provider":{"requestId":"risk_review"}}');

SELECT attempt_id
FROM payment_attempt
WHERE attempt_id IN (
    '21c2abed-b105-4f93-97d4-2fc4a50bfbfa',
    'bbfe49dd-1e54-4ac4-aa5e-abaa735b5fec'
)
  AND status = 'DECLINED'
  AND metadata #>> '{provider,reason}' = 'risk_review';

ROLLBACK;
```

As requirements change, use the same test of ownership. An extra provider diagnostic can stay in the document. A field the business must enforce belongs in a typed column. A new recurring query deserves a measured access path. Making those three decisions separately keeps the write model understandable and the support query predictable.

**Key points**
- Model stable facts first and add a bounded `jsonb` object for variable context.
- Test paths with near misses so a query proves it matches structure, not just text.
- Use query plans and write measurements to decide when to index or promote a field.
