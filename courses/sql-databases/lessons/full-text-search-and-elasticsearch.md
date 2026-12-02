# Full-Text Search and Elasticsearch

A customer searches your bookstore for `running shoes`. The catalog contains *A Runner’s Guide to Running Shoes* and *Shoe Repair for Runners*. The first should be easy to find. The second should not rank first just because its title contains a word related to `shoes`. A substring check can answer “Does this exact sequence of characters occur?” It cannot tell you which book is the better match.

You start in PostgreSQL. It can reduce `shoes` to a searchable form, find documents containing both search terms, and give matches in the title more weight than matches in the description. The search runs against the same database that stores the books, so an edit and its search representation stay in the same transaction.

Later, the catalog team wants different rules for titles and descriptions, exact filters for language and publication status, and a way to tune ranking without moving the catalog itself. You add Elasticsearch as a separate search service. PostgreSQL still owns the book; Elasticsearch holds a copy of the fields needed for search.

The first time an editor changes a title, the edit succeeds but the search page still shows the old title. That gap is part of the design: committing a row in PostgreSQL and making a new document visible to Elasticsearch searches are separate events.

**Full-text search turns text into searchable terms and ranks matching documents; Elasticsearch is a separate service that builds and queries those term indexes.**

## Start With the Search Contract

Decide what a match means before you choose where to run the query. For this catalog, a search for `running shoes` must find both terms in the searchable text. A title match should generally count more than a description match. Only published books in the requested language are eligible. An empty search is not a request to list everything; the browse page handles that.

An *analyzer* turns text into terms. It can split text into words, lowercase those words, drop frequent words such as `the`, and reduce related word forms to a common form. That last step is *stemming*. For example, an English analyzer can reduce `running` to `run`. This helps match inflections, but it does not establish that `sneaker` and `shoe` are synonyms. That would require another rule and its own tests.

An *inverted index* maps a term to the documents that contain it. Instead of opening each book to check for `shoe`, the engine looks up `shoe` and gets a list of candidate document IDs. Each such list is called a *postings list*. The engine can intersect the lists for `run` and `shoe` to find documents containing both.

```mermaid
flowchart LR
    Text["Book text"] --> Terms["Analyzed terms"]
    Terms --> Lists["Postings lists"]
    Query["Search text"] --> QTerms["Analyzed query terms"]
    QTerms --> Match["Matching book IDs"]
    Lists --> Match
    Match --> Rank["Ranked results"]
```
1. **Book text** is split and normalized into **Analyzed terms** so inflections and capitalization do not require an exact character match.
2. **Analyzed terms** build **Postings lists**, one list of book IDs per indexed term.
3. **Search text** passes through the query analyzer to produce **Analyzed query terms** compatible with those in the index.
4. **Analyzed query terms** select **Postings lists**. Intersecting the relevant lists produces **Matching book IDs** when both terms are required.
5. **Matching book IDs** become **Ranked results** after the engine applies eligibility rules and scores the remaining matches.

Keep eligibility separate from ranking. `language = en` and `published = true` are filters: they answer yes or no. A title match contributes to the score: it helps decide which eligible book comes first. If you mix those jobs, you can end up tuning a score to hide a draft when the draft should never have been eligible.

For a small catalog, PostgreSQL is a good first implementation. Compare these two queries on the same data. The first is wrong for this contract, though it would be useful if a user explicitly asked for a literal substring.

```sql
SELECT id, title
FROM books
WHERE published
  AND language = 'en'
  AND lower(title || ' ' || description) LIKE '%running shoes%';
-- This requires the words to be adjacent, in this order.
```

In PostgreSQL, a `tsvector` holds normalized document terms, and a `tsquery` represents the terms and operators to match against them. A stored generated column keeps the vector in step with the row. A Generalized Inverted Index, or GIN index, lets PostgreSQL find candidate rows using terms from that vector. This example assumes `title` and `description` are non-null and indexes English text with an explicit configuration.

```sql
ALTER TABLE books
ADD COLUMN search_document tsvector
GENERATED ALWAYS AS (
    setweight(to_tsvector('english', title), 'A') ||
    setweight(to_tsvector('english', description), 'B')
) STORED;

CREATE INDEX books_search_document_gin
ON books USING GIN (search_document);

WITH input AS (
    SELECT plainto_tsquery('english', 'running shoes') AS terms
)
SELECT books.id, books.title,
       ts_rank(books.search_document, input.terms) AS score
FROM books
CROSS JOIN input
WHERE books.published
  AND books.language = 'en'
  AND books.search_document @@ input.terms
ORDER BY score DESC, books.id
LIMIT 20;
```

`plainto_tsquery` requires the remaining terms after analysis, but not a particular word order. `@@` tests whether a document matches. `ts_rank` uses the weights in the vector, so a title hit can contribute more than a description hit. The GIN index helps find matches; it does not deliver them in score order. For a very common query, PostgreSQL may still have many rows to score and sort before returning 20.

Start here if you need transactional visibility and modest relevance rules. Move to a separate search service when you can name the requirement that justifies it: for example, independent search capacity, different analysis by field, or relevance experiments that should not compete with catalog queries for the same database resources.

**Key points**
- A substring query such as `LIKE '%running shoes%'` gives you neither stemming nor relevance ranking.
- Filters decide eligibility; scores order the eligible matches.
- PostgreSQL can provide indexed, ranked search without a second service.

## Build the Catalog Search

An Elasticsearch *index* is a named collection of documents. A *document* is a JSON record, and a *mapping* defines how the engine interprets its fields. Use the book ID as the document ID. Keep `title` and `description` as analyzed `text`, `language` as an exact-match `keyword`, and `published` as a `boolean`. An explicit mapping prevents the first imported document from deciding how later documents are searched.

The versioned name `books-v1` identifies the physical index. An *alias* is a stable name that points to an index. The application will search `books-read`, so you can rebuild the physical index later without changing application code.

```mermaid
flowchart LR
    Row["PostgreSQL book row"] --> Copy["Search document"]
    Mapping["Books mapping"] --> Index["books-v1"]
    Copy --> Index
    App["Catalog search service"] --> Alias["books-read"]
    Alias --> Index
```
1. **PostgreSQL book row** is the authoritative record. Its ID and search fields become a **Search document**, not a copy of every catalog column.
2. **Books mapping** defines the field types and analyzers for **books-v1** before any documents arrive.
3. **Search document** is written to **books-v1** under the book ID, so writing the same ID replaces that document rather than creating a second hit.
4. **Catalog search service** sends queries to **books-read** instead of naming a physical index.
5. **books-read** points those queries at **books-v1**. Changing that pointer later lets the same service query a rebuilt index.

Run these requests in Elasticsearch’s API console or send their method, path, and JSON to your development cluster. The example creates the index and writes one fixture. `refresh=wait_for` makes the fixture visible to search before the write request returns; it is useful for a small setup script, not the default for every catalog update.

```http
PUT /books-v1
{
  "mappings": {
    "properties": {
      "title":       { "type": "text", "analyzer": "english" },
      "description": { "type": "text", "analyzer": "english" },
      "language":    { "type": "keyword" },
      "published":   { "type": "boolean" }
    }
  },
  "aliases": {
    "books-read": {}
  }
}

PUT /books-v1/_doc/42?refresh=wait_for
{
  "title": "A Runner's Guide to Running Shoes",
  "description": "Choose footwear for road and trail training.",
  "language": "en",
  "published": true
}
```

For the Java application, use `spring-boot-starter-restclient` and, if you expose the service over Spring MVC, `spring-boot-starter-webmvc`. The following service uses `RestClient` to send the search request. It uses typed records for the response envelope and maps only the fields required for the result page. Configure the connection separately from the search logic.

```yaml
catalog:
  search:
    base-url: ${CATALOG_SEARCH_BASE_URL}
    username: ${CATALOG_SEARCH_USERNAME}
    password: ${CATALOG_SEARCH_PASSWORD}
```

Set these variables to the HTTPS endpoint and the username and password of a dedicated Elasticsearch user with read access to `books-read`. Use the cluster’s trusted certificate chain; do not disable certificate validation. Give the indexing process separate credentials. Elasticsearch index permissions do not replace the application’s rules about which books a reader can see.

```java
package com.example.catalogsearch;

import java.net.http.HttpClient;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class CatalogSearchConfiguration {

    @Bean
    RestClient catalogSearchClient(
            RestClient.Builder builder,
            @Value("${catalog.search.base-url}") String baseUrl,
            @Value("${catalog.search.username}") String username,
            @Value("${catalog.search.password}") String password) {

        HttpClient httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(1))
                .build();
        var requestFactory = new JdkClientHttpRequestFactory(httpClient);
        requestFactory.setReadTimeout(Duration.ofSeconds(2));

        return builder.baseUrl(baseUrl)
                .requestFactory(requestFactory)
                .defaultHeaders(headers -> headers.setBasicAuth(username, password))
                .build();
    }
}
```

The request below requires both terms to match within one field; it does not match `running` in the title and `shoes` only in the description. That follows from how `multi_match` with `best_fields` applies `operator: and`. Decide whether that is what you want before shipping it. In this example, the PostgreSQL vector allows terms to match across both fields, so switching backends is not a transparent substitution. Add a split-field book to your test catalog and make the expected outcome explicit.

```java
package com.example.catalogsearch;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;

@Service
public class CatalogSearch {

    private final RestClient client;

    public CatalogSearch(@Qualifier("catalogSearchClient") RestClient client) {
        this.client = client;
    }

    public List<BookResult> searchEnglishBooks(String query) {
        Objects.requireNonNull(query, "query");
        String text = query.strip();
        if (text.isEmpty() || text.codePointCount(0, text.length()) > 200) {
            throw new IllegalArgumentException("Enter 1 to 200 Unicode code points.");
        }

        var body = Map.of(
                "size", 20,
                "track_total_hits", false,
                "_source", List.of("title"),
                "query", Map.of("bool", Map.of(
                        "must", List.of(Map.of("multi_match", Map.of(
                                "query", text,
                                "type", "best_fields",
                                "fields", List.of("title^3", "description"),
                                "operator", "and"))),
                        "filter", List.of(
                                Map.of("term", Map.of("language", "en")),
                                Map.of("term", Map.of("published", true))))));

        SearchResponse response = client.post()
                .uri("/books-read/_search?allow_partial_search_results=false")
                .contentType(MediaType.APPLICATION_JSON)
                .body(body)
                .retrieve()
                .body(SearchResponse.class);

        return Objects.requireNonNull(response, "Empty search response")
                .hits().hits().stream()
                .map(hit -> new BookResult(hit.id(), hit.source().title()))
                .toList();
    }

    public record BookResult(String id, String title) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record SearchResponse(Hits hits) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Hits(List<Hit> hits) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Hit(
            @JsonProperty("_id") String id,
            @JsonProperty("_source") BookSource source) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record BookSource(String title) {}
}
```

The request gives the title field a boost of `3`. That boosts the title contribution; it does not promise a title hit will always outrank every description hit. The filters do not contribute to the score. The application supplies the query structure and inserts user text only as a value. Do not pass the search box straight through as operator syntax, and do not let clients specify arbitrary fields or result sizes.

The service leaves transport failures as failures rather than translating them into an empty result. Handle that distinction at your HTTP boundary: “search is unavailable” and “no books matched” mean different things to the customer.

**Key points**
- Map analyzed text and exact filter fields explicitly before loading documents.
- Use `books-read` as a stable query target and limit the result shape at the service boundary.
- Test field matching rules, not just whether a known title can be found.

## Under the Hood

During application startup, Spring creates the `RestClient` bean and injects it into `CatalogSearch`. That constructs the Java HTTP client and configures credentials and timeouts; it does not create `books-v1` or run a search. The separate index-creation request records the mapping and allocates *shards*. A shard is an independently searchable part of an index. Each shard copy uses a Lucene index, and each Lucene index contains *segments*: immutable groups of indexed data that can be searched together.

During indexing, Elasticsearch routes document `42` to its primary shard. It parses the JSON against the mapping and analyzes `title` and `description` separately. Lucene’s `IndexWriter` adds indexed data for the terms, including postings that record document membership and, for these text fields, term positions. Elasticsearch also retains `_source`, the document content it can return in a hit. The postings answer “which documents match?”; `_source` answers “what document data should I return?”

A *refresh* makes recently indexed changes available to a new searcher, the component that reads the shard’s visible segments. A successful write response without a refresh guarantee is not a promise that the next search can see the document. A refresh is also not a database commit. It changes search visibility, not the transaction that wrote the book in PostgreSQL. When replacing a document, Lucene can write the new version and mark the old one deleted; background merges later consolidate segments and reclaim deleted data.

The diagram and walkthrough show the usual multi-shard query-then-fetch path. When only one shard is searched, Elasticsearch can query and fetch in a single shard request without a second coordinator-to-shard round trip.

```mermaid
sequenceDiagram
    participant App as App
    participant Coord as Coordinator
    participant Shard as Shard
    participant Lucene as Lucene
    Note over Coord,Shard: Multi-shard query then fetch
    App->>Coord: Send search to books-read
    Coord->>Shard: Query one selected copy per participating shard
    Shard->>Lucene: Search visible segments
    Lucene-->>Shard: Return top local matches
    Shard-->>Coord: Send shard-local document references and scores
    Coord->>Shard: Fetch winners held by this shard
    Shard->>Lucene: Read winner sources
    Lucene-->>Shard: Return stored sources
    Shard-->>Coord: Send filtered source and hit metadata
    Coord-->>App: Return ordered hits
```
1. **App** sends the JSON query for `books-read` to **Coordinator**, the Elasticsearch node that received the request. The node resolves the alias to its target and determines which shards participate.
2. **Coordinator** sends the query to **Shard**, representing one selected copy of each participating shard. The shard query phase runs in parallel across selected shards.
3. **Shard** turns the search request into Lucene queries and asks **Lucene** to search the segments visible to that shard’s searcher.
4. **Lucene** reads the term and filter structures and returns the top local matches. At this point, a match can be represented by a Lucene document ID and a score, without loading the book title.
5. **Shard** sends the candidate IDs and scores to **Coordinator**. The coordinator combines candidates from the different shards and determines the global winners.
6. **Coordinator** asks **Shard** to fetch only the global winners it holds. A shard with no winners does not need to fetch book contents for this page.
7. **Shard** asks **Lucene** to read the stored sources of those winners, now that it knows which hits will be returned.
8. **Lucene** returns the stored sources to **Shard**. The shard applies the source selection so this application gets only the requested title from `_source`.
9. **Shard** sends the requested hit data to **Coordinator**, including the hit identity needed for the final response.
10. **Coordinator** returns ordered hits to **App**, which deserializes the response and maps the hit IDs and titles to `BookResult` records.

At the Java call site, `retrieve().body(...)` blocks the caller until the result is decoded or an error occurs. The search is not executing on a Spring database connection. Elasticsearch coordinates shard work on its own nodes, and shard searches compete for search workers there. One HTTP request can therefore keep an application request thread waiting while it occupies work slots on several Elasticsearch nodes.

Inside a shard, the query analyzer applies the mapping’s English analysis to the query text. Lucene’s `IndexSearcher` searches the visible segments. For an analyzed term, the term dictionary helps locate its postings. For this request the Boolean query requires text matches and intersects them with the language and publication filters. The engine can use exact indexed representations for those filters rather than loading and comparing every original JSON document.

Lucene’s default text similarity, `BM25Similarity`, uses signals that include term frequency, document frequency, and field length. A term found in relatively few documents generally carries more weight; repeating it many times has diminishing returns. Field length normalization helps keep a long description from winning merely because it contains more words. With the usual query-then-fetch search, scoring uses shard-local term statistics. Treat the score as a ranking signal for a query, not a portable measurement of relevance across queries or index layouts.

### See It Yourself

Start with `_analyze` to see what the title mapping does to the text. Use `_explain` on the fixture to see whether it matches and which scoring factors contribute. A search profile can show where the query spends work within each shard, but profiling adds overhead and does not give you the end-to-end application latency.

```http
POST /books-v1/_analyze
{
  "field": "title",
  "text": "Running shoes"
}

GET /books-v1/_explain/42
{
  "query": {
    "match": {
      "title": {
        "query": "running shoes",
        "operator": "and"
      }
    }
  }
}

POST /books-read/_search
{
  "profile": true,
  "size": 1,
  "query": {
    "match": { "title": "running shoes" }
  }
}
```

The explanation uses a simpler query so you can isolate the title’s contribution; it is not an explanation of all the application’s filters and boosts. To diagnose an actual ranking complaint, use the exact application query body’s `query` object and the complained-about document ID.

**Key points**
- Indexing builds segment data; refresh determines when a new search can see it.
- Shards find and score local candidates before the coordinator fetches the global winners.
- `_analyze` shows terms; `_explain` shows why one document matches and scores as it does.

## Keep Search Correct Under Load

Do not write to Elasticsearch inside the same application transaction that updates PostgreSQL and assume the two writes succeed together. They do not share a commit. If you index before the database commit, a rollback can leave a book in search that never existed in the catalog. If you index after the commit, a process crash between the two steps can leave the book permanently missing.

```sql
BEGIN;
UPDATE books SET title = 'Running Shoes for Wet Trails' WHERE id = 42;
-- Wrong: an HTTP write here can survive a later database rollback.
COMMIT;
-- Moving that write here still leaves a crash window after COMMIT.
```

A *transactional outbox* is a table of pending work written in the same database transaction as the business change. The transaction commits the book and its search event together, or neither. A separate worker reads committed events and sends them to Elasticsearch. Give each book change an increasing revision; the revision belongs to the book, not to a worker or a delivery attempt. Here an existing `search_revision` column starts at zero and all search-visible changes increment it.

```sql
CREATE TABLE book_search_outbox (
    event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    book_id bigint NOT NULL,
    revision bigint NOT NULL,
    payload jsonb NOT NULL,
    delivered_at timestamptz,
    UNIQUE (book_id, revision)
);

WITH changed AS (
    UPDATE books
    SET title = 'Running Shoes for Wet Trails',
        search_revision = search_revision + 1
    WHERE id = 42
    RETURNING id, search_revision, title, description, language, published
)
INSERT INTO book_search_outbox (book_id, revision, payload)
SELECT id, search_revision,
       jsonb_build_object(
           'title', title,
           'description', description,
           'language', language,
           'published', published
       )
FROM changed;
```

The update and insert are one SQL statement. In an application transaction that also changes other catalog tables, they commit with those changes. The event contains the full projected document for that revision; the worker must not read a newer book state and send it under an older revision. With Elasticsearch external versioning, the destination accepts a write only when its version is greater than the version already stored. This prevents a late retry of revision `7` from overwriting revision `8`.

```http
PUT /books-v1/_doc/42?version=8&version_type=external
{
  "title": "Running Shoes for Wet Trails",
  "description": "Choose footwear for road and trail training.",
  "language": "en",
  "published": true
}
```

Use one versioning convention for every writer to the physical index, including initial imports. The earlier direct fixture write is for a disposable development index, not an alternate production writer. With strict external versioning, resending the same revision produces a version conflict. In this single-writer-contract design, a version conflict for that ID means the destination has already accepted that revision or a later one. Treat that specific conflict as completion, not every HTTP error.

```mermaid
flowchart TD
    Tx["Catalog transaction"] --> Outbox["Committed outbox event"]
    Outbox --> Worker["Index worker"]
    Worker --> Result{"Index result"}
    Result -->|"Accepted or stale revision"| Done["Mark delivered"]
    Result -->|"Temporary failure"| Retry["Retry with backoff"]
    Retry --> Worker
    Result -->|"Invalid document"| Review["Hold for review"]
```
1. **Catalog transaction** writes the book change and the search event together. A rollback produces no **Committed outbox event**.
2. **Committed outbox event** remains durable until **Index worker** reads it, even if the process that handled the catalog edit has stopped.
3. **Index worker** sends the document ID, revision, and payload. **Index result** distinguishes success or a known version conflict from a retryable failure or a bad document.
4. **Accepted or stale revision** leads to **Mark delivered** because the destination already has at least that revision. A crash before marking delivery may send the same event again.
5. **Temporary failure** leads to **Retry with backoff**, which waits before returning work to **Index worker**. Waiting avoids hammering a destination already under pressure.
6. **Invalid document** leads to **Hold for review**. Repeatedly sending a document that fails its mapping will not make it valid; record the error and provide a way to replay after a fix.

Run the worker with bounded batches and bounded concurrency. Do not hold a database transaction open while waiting on an Elasticsearch HTTP call. If you use the bulk API to reduce HTTP overhead, inspect each item response: an accepted HTTP request can contain item failures. Alert on the age of the oldest undelivered event, not just how many events wait. Ten updates stuck for an hour can be worse than a large batch draining normally.

Handle removal as carefully as updates. If revision `9` unpublishes a book, writing a document with `published: false` keeps its revision in the index and removes it from filtered results after refresh. Deleting the document outright and relying forever on the destination to remember its last version is unsafe; an old replay may eventually recreate it. If publication status is an access-control boundary, even a correct outbox is not enough. Recheck access against the authoritative system before returning protected titles or snippets. If that check can discard hits, allow for a short page or collect additional candidates within a fixed work budget.

A slow search is often the product of many moderately expensive operations. Wide fan-out makes one request use more shard workers. Common terms can leave many documents to consider. Deep `from`/`size` pagination asks shards for candidates the coordinator will discard. Frequent forced refreshes produce small segments and more merge work. Cap query length and page size, avoid exact total counts when not needed, and set a separate policy for deep browsing rather than incrementing offsets indefinitely.

When search starts timing out, immediate retries make an overloaded cluster do more work. Keep retries bounded and within the caller’s time budget, and avoid retrying interactively when the service is already saturated. Watch application search latency, Elasticsearch search rejections, and outbox age together. Fast searches with an aging outbox are a freshness incident; slow searches with a healthy outbox are a different problem.

**Key points**
- Commit the book and the outbox event together, then deliver outside that transaction.
- Use per-book revisions so retries and out-of-order delivery cannot replace newer data.
- Monitor freshness and query latency separately, and bound the work generated by both reads and writes.

## What Full-Text Search Is NOT

```mermaid
flowchart TD
    Need{"What do you need?"}
    Need -->|"Known identifier"| Exact["Exact lookup"]
    Need -->|"Authoritative state"| Row["PostgreSQL read"]
    Need -->|"Relevant free text"| Search["Full-text query"]
    Search -->|"Facts or meaning needed"| Verify["Domain data or separate retrieval"]
```
1. **What do you need?** separates the user’s intent before any query runs, because these paths answer different questions.
2. **Known identifier** selects **Exact lookup**. A book ID or normalized ISBN needs equality, not stemming or a relevance score.
3. **Authoritative state** selects **PostgreSQL read**. Current permission, availability, or publication state comes from the system that owns it.
4. **Relevant free text** selects **Full-text query**. A phrase typed in a search box needs analyzed matches and useful ordering.
5. **Facts or meaning needed** adds **Domain data or separate retrieval**. If lexical matches are not enough, validate a fact against structured data or evaluate another way to retrieve related documents.

### Not an Exact Lookup

An ISBN is an identifier, even though users can type it in a search box. Normalize it according to your application’s ISBN rules and look it up with equality on an indexed column. Do not analyze it as prose. Conversely, do not force `running shoes` into an exact keyword lookup and expect to match a full title. The useful design is often one input box with two deliberate query paths.

### Not the System of Record

Elasticsearch can return a book as published after the catalog transaction unpublishes it. That is a stale projection, not proof the command failed. Editing a price, checking a purchase right, or enforcing an immediate takedown requires the authoritative state. Do not make the search index your only record of those decisions just because it returns a document quickly.

### Not an Understanding of Meaning

A title containing `trail footwear` may be relevant to `running shoes` and still receive no match. Stemming relates some word forms; it does not infer concepts. A carefully managed synonym rule can cover a known vocabulary, but broad expansions can introduce irrelevant hits. Keep judged examples of both wanted and unwanted matches. Expand the search design only after those examples show which gap you are trying to close.

**Key points**
- Match identifiers with equality, not analysis and scoring.
- Use PostgreSQL for authoritative facts and current access decisions.
- Validate vocabulary and ranking changes against actual search examples.

## Putting It All Together

Start with PostgreSQL and a set of catalog examples you can judge. Include `running shoes`, a term that appears only in descriptions, a title that uses a different inflection, a draft with a perfect text match, and a book with the two terms split across fields. Check which books must be present, which must be absent, and which should come before others. Avoid testing exact scores; the order of meaningful examples is the contract.

If Elasticsearch earns its place, keep the same examples and bring up a new physical index with an explicit mapping. Backfill it from PostgreSQL using each row’s revision. Arrange for subsequent outbox events to reach the new index too while it catches up. One workable rebuild protocol starts delivery to the new index before the backfill snapshot, then keeps both paths active until the new index has caught up. Revision checks prevent a late snapshot row from overwriting a newer event. An event is not delivered to both targets merely because the write to one target succeeded.

```mermaid
flowchart LR
    Map["Create books-v2"] --> Load["Backfill and deliver changes"]
    Load --> Check["Check results and freshness"]
    Check --> Swap["Switch books-read"]
    Swap --> Watch["Watch production search"]
    Watch -->|"Pass"| Retire["Retire books-v1 later"]
    Watch -->|"Fail"| VerifyOld["Catch up books-v1 if needed and verify freshness"]
    VerifyOld -->|"Required changes are searchable"| Rollback["Return alias to books-v1"]
```
1. **Create books-v2** defines the new physical index and its mapping without changing the current search endpoint.
2. **Backfill and deliver changes** loads the catalog and applies live changes under the same revision rule. The old index continues serving traffic.
3. **Check results and freshness** verifies known queries, hidden-book behavior, and recent edits against the new index before moving readers.
4. **Switch books-read** changes the alias target in one request, leaving the application URL unchanged.
5. **Watch production search** checks user-visible results and latency while both indexes can still be kept current.
6. **Pass** leads to **Retire books-v1 later**, after the rollback window closes and you no longer need its data or delivery path.
7. **Fail** leads to a freshness check on **books-v1**. Catch it up if needed, and return the alias only after verifying that the required changes, including unpublishes, are searchable there.

After validation, switch the read alias with a single aliases request. Keep the old index until you know you can either retire it or restore it without exposing stale publication state.

```http
POST /_aliases
{
  "actions": [
    { "remove": { "index": "books-v1", "alias": "books-read", "must_exist": true } },
    { "add":    { "index": "books-v2", "alias": "books-read" } }
  ]
}
```

Rehearse three failures before calling the design ready. Stop Elasticsearch and confirm catalog edits still commit while outbox age rises. Replay an old revision after a new one and confirm the old title does not return. Finally, unpublish a book and measure how long it remains searchable; if visibility is security-sensitive, confirm that the authoritative check denies it throughout that interval. Each rehearsal tests a different boundary: availability, ordering, and freshness.

The result is not simply a better search box. It is a system with a clear owner for each decision: PostgreSQL owns the book, the delivery worker moves changes, Elasticsearch retrieves and ranks candidates, and the application decides what it may show to the reader.

**Key points**
- Choose the search backend after defining match, ranking, and freshness requirements.
- Rebuild into a new physical index, verify it, then switch the stable alias.
- Test outages, stale replays, and unpublishing before trusting the production path.
