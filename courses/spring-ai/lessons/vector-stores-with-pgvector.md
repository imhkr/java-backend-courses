# Vector Stores with pgvector

A support engineer asks, “How do I roll back a failed deployment?” Your Java service searches for those words and returns a long deployment checklist. The useful page is titled “Restore the previous release.” It never uses the phrase “roll back.”

You send both the question and the page text to an embedding model, which represents text as an ordered list of numbers called a vector. The page can now match the question even when the words differ. On your laptop, comparing the question with every stored vector works well enough.

Then you import the full runbook library. Comparing every vector costs more, and some runbooks belong to other tenants: customers whose data must stay separate. You need a query that bounds the result size, keeps the tenant restriction, and lets you measure what a faster search may miss.

PostgreSQL can store the text, its attributes, and its vector in the same row. Spring AI gives your Java service a common interface for writing and searching those rows. You still own the model choice, the database schema, and the decision about how much search accuracy to trade for speed.

**A vector store persists embeddings alongside their source content and metadata so you can retrieve permitted content by vector similarity.**

## Start with the Search Contract

A document in Spring AI is a unit of content with an ID and metadata, which are named attributes such as `tenant_id` and `source`. Our documents are short runbook excerpts. A search returns the best matches for a question, up to a limit called *top K*. It does not answer the question or check whether a runbook is correct.

An embedding has a fixed number of values called its *dimensions*. We use `text-embedding-3-small` configured for 1,536 dimensions. The database column must accept vectors of that size. More importantly, the question and the stored text must be embedded into the same vector space. For this OpenAI example, use the same model and dimensions for both. If a provider defines separate document and query settings for retrieval, use the matched pair. Two models can produce vectors of equal length without assigning the same meaning to their coordinates.

We rank results by *cosine distance*, which compares the directions of two vectors. For nonzero vectors, cosine distance is one minus cosine similarity. Smaller distance is better; larger similarity is better. A similarity threshold of `0.70` excludes weaker matches according to this metric. It does not mean a result has a 70 percent chance of being relevant.

```mermaid
flowchart LR
    Q["Rollback question"] --> M["Embedding model"]
    M --> V["Question vector"]
    V --> S["Tenant-scoped search"]
    T["Authorized tenant"] --> S
    S --> R["Up to five excerpts"]
```
1. **Rollback question** goes to **Embedding model**, which represents its text numerically.
2. **Embedding model** produces **Question vector** in the same coordinate system as the stored vectors.
3. **Question vector** goes to **Tenant-scoped search**, where it supplies the distance calculation.
4. **Authorized tenant** also goes to **Tenant-scoped search**, where it restricts which rows may be returned. The caller gets this value from trusted authorization context, not from the question.
5. **Tenant-scoped search** returns **Up to five excerpts**. A small tenant or a strict threshold can leave fewer than five, including none.

Use vector search when people ask for the same thing in different words. Use an ordinary database lookup for an exact error code such as `DEPLOY_042`. Keep the two operations distinct: the code is authoritative, while the vector ranking is an estimate of relevance.

**Key points**
- Use the same embedding model and settings for writes and queries.
- Treat top K as a maximum and the similarity threshold as a ranking cutoff, not a confidence score.
- Keep tenant identity separate from the question text.

## Wire the Store and Own the Schema

Add these entries to a Maven project that already uses the Spring Boot `4.2.0` parent. Import the Spring AI bill of materials, which aligns Spring AI dependency versions, and add the starters for the embedding provider and the vector store. The PostgreSQL JDBC driver lets the Java process talk to the database.

```xml
<properties>
    <java.version>25</java.version>
    <spring-ai.version>2.1.0</spring-ai.version>
</properties>

<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-bom</artifactId>
            <version>${spring-ai.version}</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-starter-model-openai</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-starter-vector-store-pgvector</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
</dependencies>
```

Configure `application.yml` with explicit dimensions and distance type. Schema initialization is off because a database migration owns the table. The runtime account should have only the access it needs to read and write rows; installing an extension and creating an index are deployment operations.

```yaml
spring:
  datasource:
    url: "${RUNBOOK_JDBC_URL}"
    username: "${RUNBOOK_DB_USER}"
    password: "${RUNBOOK_DB_PASSWORD}"
  ai:
    openai:
      api-key: "${OPENAI_API_KEY}"
      embedding:
        options:
          model: text-embedding-3-small
          dimensions: 1536
    vectorstore:
      pgvector:
        schema-name: public
        table-name: vector_store
        dimensions: 1536
        distance-type: COSINE_DISTANCE
        initialize-schema: false
```

Install pgvector on the PostgreSQL server before running the migration. `CREATE EXTENSION` activates an installed extension in the current database; it does not install the server files. Enable it with a deployment role permitted to create the extension. The `vector(1536)` type enforces the dimension count. `jsonb` stores metadata as structured JSON that PostgreSQL can query. The primary key gives each excerpt a stable identity.

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.vector_store (
    id uuid PRIMARY KEY,
    content text NOT NULL,
    metadata jsonb NOT NULL,
    embedding vector(1536) NOT NULL
);
```

Start without a vector index. An *exact search* compares the query vector with every eligible vector and returns the nearest ones. That gives you a baseline against which to judge faster searches. The primary-key index still supports row identity; it does not speed up vector distance ordering.

```mermaid
flowchart LR
    D["Deployment role"] --> E["Vector extension"]
    E --> T["Vector table"]
    C["Spring Boot configuration"] --> S["Vector store bean"]
    S --> M["Embedding model"]
    S --> J["JDBC access"]
    J -->|"Runs SQL against"| T
```
1. **Deployment role** enables **Vector extension** in the target database.
2. **Vector extension** supplies the type used by **Vector table**. The migration creates that table before the service needs it.
3. **Spring Boot configuration** supplies the options used to create **Vector store bean**, including the table name and distance type.
4. **Vector store bean** uses **Embedding model** to turn documents and questions into vectors.
5. **Vector store bean** uses **JDBC access** to write and query rows; the bean does not keep the stored vectors in Java memory.
6. **JDBC access** uses the application's credentials to connect to PostgreSQL and runs SQL against **Vector table**.

Put tenant scoping in a service so a support feature cannot innocently omit it. The example writes two excerpts under fixed UUIDs reserved for the demo. Call `addDemoRunbooks` from an explicit setup step with a trusted tenant ID, not at application startup. In a real system, allocate stable IDs per tenant and excerpt. Never reuse a row ID across tenants: an update to the same ID can replace the existing content and metadata.

```java
package com.example.runbooks;

import java.util.List;
import java.util.Map;
import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.SearchRequest;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.ai.vectorstore.filter.FilterExpressionBuilder;
import org.springframework.stereotype.Service;

@Service
public class RunbookSearch {

    private final VectorStore store;

    public RunbookSearch(VectorStore store) {
        this.store = store;
    }

    public void addDemoRunbooks(String authorizedTenantId) {
        store.add(List.of(
                new Document(
                        "e02d0d09-d5a8-49e4-b973-6185a10fa520",
                        "Restore the previous release. Select the last healthy image digest "
                                + "and verify readiness before reopening traffic.",
                        Map.of("tenant_id", authorizedTenantId, "source", "release-restore")),
                new Document(
                        "a1fe4dfb-7340-417f-a199-30cf131f331a",
                        "Rotate the database password. Update the secret and verify that "
                                + "new connections authenticate before revoking the old password.",
                        Map.of("tenant_id", authorizedTenantId, "source", "database-credentials"))));
    }

    public List<Document> find(String authorizedTenantId, String question) {
        if (authorizedTenantId == null || authorizedTenantId.isBlank()) {
            throw new IllegalArgumentException("An authorized tenant ID is required");
        }

        var filters = new FilterExpressionBuilder();
        return store.similaritySearch(SearchRequest.builder()
                .query(question)
                .topK(5)
                .similarityThreshold(0.70)
                .filterExpression(filters.eq("tenant_id", authorizedTenantId).build()) // Scope in SQL.
                .build());
    }
}
```

The builder expresses a comparison between an attribute and a value. It keeps the application from assembling a filter expression by concatenating strings. It does not establish that the caller owns that tenant ID. The service boundary must supply an ID derived from the application's access checks; an HTTP field named `tenant_id` is not enough.

**Key points**
- Migrate the extension and table before deploying the application.
- Declare the embedding size in both model configuration and database schema.
- Apply the tenant filter in the database query and derive its value from trusted authorization context.
- Keep an exact-search baseline before adding an approximate index.

## Under the Hood

At startup, the pgvector starter's auto-configuration, `PgVectorStoreAutoConfiguration`, constructs a `PgVectorStore` when the required beans are present and the application has not supplied a replacement. `PgVectorStore` implements `VectorStore`. It uses an `EmbeddingModel` for text conversion and a `JdbcTemplate` for SQL. With the schema already managed by migrations and dimensions set explicitly, you are not asking the store to create tables or infer a vector size.

The database index is a separate lifecycle. Spring creates a Java bean during startup; PostgreSQL creates a database index when an operator runs the corresponding SQL. Restarting the application does not rebuild a migration-owned index. Changing the model property also does not re-embed the data that is already in the table.

On a write, `store.add(List<Document>)` hands the documents to the store. `PgVectorStore` obtains embeddings through the `EmbeddingModel` contract and writes document IDs, text, metadata, and vectors through JDBC. The SQL can update a row when its ID already exists. That makes stable IDs useful for repeating a write, but it does not make the provider call free or remove old rows that were omitted from the new batch.

A query uses a different input shape: one question rather than a collection of document texts. Trace the `similaritySearch` call in `RunbookSearch.find`:

```mermaid
sequenceDiagram
    participant App as Service
    participant Store as Pg store
    participant Model as Embed model
    participant Jdbc as JDBC
    participant Db as Postgres
    App->>Store: Search request
    Store->>Store: Translate metadata filter
    Store->>Model: Embed question
    Model-->>Store: Query vector
    Store->>Jdbc: Run filtered query
    Jdbc->>Db: SQL and bound values
    Db-->>Jdbc: Rows and distances
    Jdbc-->>Store: Mapped documents
    Store-->>App: Search results
```
1. **Service** sends **Pg store** a search request containing the question, tenant filter, threshold, and limit. **Pg store** translates the metadata filter into a PostgreSQL predicate before requesting the embedding.
2. **Pg store** asks **Embed model** to embed the question. With OpenAI configured, this requires a provider request before the database can rank the rows.
3. **Embed model** returns **Query vector** to **Pg store** as numeric values. The store does not send the raw question to PostgreSQL for a text search.
4. **Pg store** asks **JDBC** to run the filtered query using the distance operation for the configured metric.
5. **JDBC** sends SQL and bound values to **Postgres**. PostgreSQL plans the query and chooses how to retrieve rows.
6. **Postgres** sends **Rows and distances** back to **JDBC**. The database applies the query predicates, orders the matches by distance, and limits the result.
7. **JDBC** returns **Mapped documents** to **Pg store**. The store's row mapping uses the selected content, metadata, and distance to construct the results and expose similarity scores.
8. **Pg store** returns **Search results** to **Service**. An empty result means the query completed without returning rows. An exact search found no qualifying rows; an approximate search may have missed them. A failed embedding request is an error, not an empty result.

The call is synchronous. The calling Java thread waits for the embedding request, then waits for JDBC. PostgreSQL executes the query in its server process, not on the Java thread. Avoid starting a database transaction around the whole service operation just to perform this search. Depending on how the transaction is configured, that can hold a pooled connection while the application is still waiting for the provider.

In PostgreSQL, pgvector uses `<=>` for cosine distance. For a nonzero query vector, a similarity cutoff of `0.70` corresponds to a distance cutoff of `0.30`. The following SQL illustrates the query shape, not verbatim Spring AI output. It uses an existing excerpt's embedding as a probe so you can run it without making a provider request. Prepare and execute it in a session connected to a database containing the two demo rows for `northwind`.

```sql
PREPARE runbook_probe(vector, text, double precision, integer) AS
SELECT id, content, metadata, embedding <=> $1 AS distance
FROM public.vector_store
WHERE metadata ->> 'tenant_id' = $2
  AND (embedding <=> $1) <= $3
ORDER BY embedding <=> $1
LIMIT $4;

SELECT embedding::text AS query_vector
FROM public.vector_store
WHERE id = 'e02d0d09-d5a8-49e4-b973-6185a10fa520'
  AND metadata ->> 'tenant_id' = 'northwind'
\gset

EXPLAIN (ANALYZE, BUFFERS)
EXECUTE runbook_probe(:'query_vector', 'northwind', 0.30, 5);
```

Run that block in `psql`, PostgreSQL's interactive client, because `\gset` is a client command. The selected value becomes the `query_vector` variable for the `EXECUTE` statement. `EXPLAIN (ANALYZE, BUFFERS)` runs the query and reports the actual plan, row counts, and buffer activity. With a tiny data set, a scan and sort can be cheaper than accessing an index. That is not evidence that the index will be useless on the full library.

Keep `ORDER BY embedding <=> $1` in custom SQL when you want PostgreSQL to consider a cosine vector index. Sorting by a rewritten similarity expression such as `ORDER BY 1 - (embedding <=> $1) DESC` gives the same mathematical ranking, but does not give pgvector the direct ascending distance order it needs for an index scan.

### See It Yourself

Set `logging.level.org.springframework.jdbc.core.JdbcTemplate=DEBUG` in a local profile, or temporarily add this configuration to `application.yml`. Ask one question and look for the search statement. Then run the `psql` probe to study the plan separately. The example probe uses a simpler tenant predicate than the Spring AI query may generate, so use the actual application predicate and representative parameters when investigating production performance.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

For the Java call order, place a breakpoint in `PgVectorStore.doSimilaritySearch`. Step through embedding and SQL execution with one document loaded. Compare a query that has no qualifying rows with a query whose embedding call fails. A local debugger makes the distinction visible without turning on bound-parameter logging for vectors. Spring AI writes the converted filter into the SQL text as a jsonpath literal, so the DEBUG statement log already contains filter values such as tenant IDs. Keep that logging in a local profile.

**Key points**
- Startup wires the store; each search embeds its question before executing SQL.
- PostgreSQL computes distance and ordering; the Java process maps the limited result.
- A direct ascending distance expression makes vector index ordering possible.
- Measure the provider call and the SQL query separately.

## Tune the Index Against Real Queries

An *approximate nearest-neighbor* index tries to return the closest vectors without comparing every eligible row. *Recall at K* measures how many of the exact search's first K results the approximate search also returns. For a query with five exact matches, finding four of them is recall at five of `4/5`. Track that separately from human judgments of relevance: matching the exact ranking closely does not prove that the ranking is useful.

A common pgvector index is HNSW, short for *hierarchical navigable small world*. It builds a graph of nearby vectors. During a search, PostgreSQL navigates that graph to find promising candidates instead of scanning every vector. The graph costs disk space, memory during builds, and work on inserts. If your tenants are small and exact search already meets the latency target, those costs may buy you nothing.

Build an index whose *operator class*, the set of operations that the index supports for a column, matches the query metric. `vector_l2_ops` is for Euclidean distance, not cosine. The wrong statement below is valid SQL, but its index cannot supply cosine ordering. Run only the second statement for this application, outside a transaction block.

```sql
-- Wrong for cosine queries: this index supports Euclidean ordering.
CREATE INDEX vector_store_wrong_l2_idx
ON public.vector_store USING hnsw (embedding vector_l2_ops);

-- Right: the operator class matches the cosine distance operator.
CREATE INDEX CONCURRENTLY vector_store_cosine_hnsw_idx
ON public.vector_store USING hnsw (embedding vector_cosine_ops);
```

`CONCURRENTLY` lets writes continue during the build, but the build still uses database resources and can take longer. Plan for disk and memory usage, watch the build, and check whether a failed build left an invalid index before retrying. An index is not automatically the right plan for every tenant size.

```mermaid
flowchart LR
    Q["Same question and tenant"] --> E["Exact baseline"]
    Q --> A["HNSW query"]
    E --> C["Compare result IDs"]
    A --> C
    C --> R["Recall at K"]
    A --> L["Query latency"]
    E --> L
```
1. **Same question and tenant** goes to **Exact baseline** with a fixed query vector, threshold, and K. The baseline provides the reference IDs.
2. **Same question and tenant** also goes to **HNSW query** with the same values, so differences are attributable to the search path rather than embedding variation.
3. **Exact baseline** sends its IDs to **Compare result IDs**.
4. **HNSW query** sends its IDs to **Compare result IDs**.
5. **Compare result IDs** produces **Recall at K** by dividing the overlap by the number of qualifying exact results, up to K. Report queries with no exact matches separately.
6. **HNSW query** also contributes **Query latency**. Measure the baseline's latency too, and compare both at realistic concurrency before accepting the recall trade-off.

The hard case is a selective filter, one that matches a small fraction of the table. With an approximate index scan, the scan can find nearby candidates and PostgreSQL can then discard those outside the tenant. If too few candidates survive, you can get one result even though an exact search finds five. That is a retrieval problem, not evidence that the tenant filter failed.

Measure on the same data snapshot. A simple reference is a test copy without the vector index; check the plan for both paths because a query against an indexed table may still use an exact scan. Reuse the same vectors, and include small and large tenants, common questions, and queries with no qualifying results. Compare results before changing the model or threshold so you can attribute any difference to the index.

On a pgvector installation that supports iterative index scans, you can test allowing an HNSW scan to continue looking when too few rows survive filtering. `strict_order` preserves distance ordering among results from the scan; it does not make the search exact. A larger `hnsw.ef_search` asks the scan to consider more candidates. The number below is a test value, not a recommendation. Test these changes with the prepared statement from `psql` in the same database session:

```sql
BEGIN;

SET LOCAL hnsw.ef_search = 100;
SET LOCAL hnsw.iterative_scan = strict_order;

EXPLAIN (ANALYZE, BUFFERS)
EXECUTE runbook_probe(:'query_vector', 'northwind', 0.30, 5);

ROLLBACK;
```

`SET LOCAL` limits the changes to that transaction, so the setting will not leak to the next user of a pooled connection. Check both the returned IDs and the plan; `EXPLAIN` does not print the result rows. If the extra scanning consumes too much CPU under concurrency, compare a tenant-first exact query for small tenants rather than increasing the scan effort for everyone. Check the actual filter expression before adding a conventional metadata index: a different predicate may not use it.

In production, report provider latency, database latency, result counts, and failures separately. A drop in result count can come from a stricter threshold, selective filters, stale data, or an approximate scan that did not find enough candidates. Retrying the same query at the same settings does not diagnose any of those. A known test question with a labeled runbook and a known tenant gives you a better starting point.

**Key points**
- Match `vector_cosine_ops` to `<=>`; an index for another metric does not supply cosine order.
- Compare approximate search with verified exact plans and the same query vectors.
- Selective tenant filters can reduce the number of results from approximate scans.
- Judge tuning by recall and latency under realistic load, not by the presence of an index.

## What a Vector Store Is NOT

```mermaid
flowchart TD
    S["Vector store"] --> A["Not authorization"]
    S --> K["Not an exact lookup"]
    S --> P["Not prompt assembly"]
```
1. **Vector store** retrieves content, but **Not authorization** means it does not decide who is entitled to request it.
2. **Vector store** ranks by distance, but **Not an exact lookup** means it does not guarantee literal identifiers are found or ranked first.
3. **Vector store** returns excerpts, but **Not prompt assembly** means it does not decide what a chat model receives.

### Not Authorization

One tempting design is to query across all tenants, take the first five hits, then strip foreign results in Java. That fetches rows the request should never read. It also ranks the wrong population: five foreign hits can crowd out the right runbook even if the Java filter is correct.

```java
package com.example.runbooks;

import java.util.List;
import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.SearchRequest;
import org.springframework.ai.vectorstore.VectorStore;

public class UnsafeRunbookSearch {

    private final VectorStore store;

    public UnsafeRunbookSearch(VectorStore store) {
        this.store = store;
    }

    public List<Document> find(String authorizedTenantId, String question) {
        return store.similaritySearch(SearchRequest.builder()
                        .query(question)
                        .topK(5) // Wrong: these are the top five across all tenants.
                        .build())
                .stream()
                .filter(document ->
                        authorizedTenantId.equals(document.getMetadata().get("tenant_id")))
                .toList();
    }
}
```

Do not wire this class into the application. `RunbookSearch` applies the tenant predicate to the database query instead. Also scope writes and deletes; read filtering cannot fix an update that overwrites another tenant's row. If you require the database to enforce tenant boundaries independently of application queries, evaluate row-level security, which uses PostgreSQL policies to restrict row access. Design that separately and test with the actual runtime role and connection-sharing setup.

### Not an Exact Lookup

A vector can make `DEPLOY_042` look similar to `DEPLOY_024`, or rank a passage with no error code above either. For a field whose value must match exactly, query that value with equality. If you store an `error_code` attribute, a lookup can look like this:

```sql
SELECT id, content
FROM public.vector_store
WHERE metadata ->> 'tenant_id' = 'northwind'
  AND metadata ->> 'error_code' = 'DEPLOY_042';
```

Those are fixed literals for illustration; bind both values in application code. If exact lookup becomes frequent, consider a dedicated typed column and an ordinary index. Vector similarity earns its place when wording varies, not when equality is already the contract.

### Not Prompt Assembly

A result may contain 20 words or 2,000. Top K counts documents; it does not bound the number of *tokens*, the pieces of text counted by the chat model. Nor does a high score prove an excerpt is current, correct, or safe to follow. A separate component chooses which excerpts fit the generation request, identifies their sources, and handles the case where no useful evidence was found. You can test all of the retrieval behavior in this lesson without invoking a chat model.

**Key points**
- Filter in SQL before returning rows; do not repair unscoped retrieval in Java.
- Use equality for identifiers with exact semantics.
- A ranked result is evidence for a later step, not a prompt or an answer.

## Putting It All Together

Start with one tenant, two runbooks, and no vector index. Run the migration, configure the embedding model, add the demo excerpts, and call `RunbookSearch.find` with the rollback question. Check that every hit belongs to the tenant and inspect its `source` and score. Do not assume an exact score or even a nonempty result: if the intended excerpt falls below the cutoff, inspect an exact search with the cutoff relaxed before changing the production policy.

Next, test separation with an authorized tenant that has no documents. It must receive no results even when another tenant has a close match. To test two populated tenants, insert a foreign excerpt under a different UUID, using wording closer to the question than the local runbook. Verify that the foreign row is never returned and that the local row can still qualify. Do not run `addDemoRunbooks` twice with different tenants to create that fixture; its fixed IDs would replace the first tenant's rows.

Treat an embedding model change as a data migration. A change in dimensions makes old and new vectors incompatible with the same fixed-size column. A change that keeps the dimensions can be worse operationally: the database accepts the vectors even though distance between the old and new representations is no longer meaningful. Give the new model a separate table, re-embed from the source text, and validate before switching reads.

```mermaid
flowchart LR
    O["Current model and table"] --> R["Serve current reads"]
    S["Source excerpts"] --> N["New model and table"]
    N --> V["Validate new retrieval"]
    V -->|"Pass"| C["Switch model and table"]
    V -->|"Fail"| R
```
1. **Current model and table** continue to **Serve current reads** while you prepare the replacement.
2. **Source excerpts** feed **New model and table**, preserving document identity and tenant metadata while creating fresh vectors.
3. **New model and table** go through **Validate new retrieval**. Check dimensions, row coverage, tenant separation, labeled matches, and latency. If source data changes during the migration, also verify that the replacement has caught up.
4. On **Pass**, **Switch model and table** together. Switching just one can send vectors from the wrong model into the search.
5. On **Fail**, continue to **Serve current reads** and diagnose the difference before retrying the cutover.

Keep the old configuration and table available for rollback until the new read path has proved itself and you know how to account for changes since the switch. The same discipline applies to index changes: keep the exact baseline, measure the trade-off, and make removal an option if the index does not meet your retrieval or load targets.

**Key points**
- Prove relevance, empty-result behavior, and tenant separation before optimizing.
- Add an approximate index only when the exact baseline misses a measured performance target.
- Re-embed into a separate table and switch the model and table together.
