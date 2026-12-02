# Embeddings and Similarity Search

A support engineer types “keep the last four digits, hide the rest” into the help center. The search returns an article about PIN rules. The answer they need is in a runbook titled “Masking account numbers,” which never uses the phrase “last four digits.”

The two pieces of text describe the same operation in different words. A search based on matching words has little evidence that they belong together. A search that represents the meaning of each passage as a list of numbers can find a connection without an exact phrase match.

The team tries the new search on a second query: “What changed in `ERR-4102`?” This time the old search wins. The exact error code matters more than the general meaning, and the new search puts a page about `ERR-4103` first. The team now has two different kinds of evidence, not a replacement that wins on every query.

In retrieval-augmented generation (RAG), an application finds relevant passages and gives them to a language model as context for its answer. A wrong passage can lead to a plausible but wrong answer, so you need to understand what your search ranks, what it discards, and what its score actually means.

**An embedding is a model-produced vector, or ordered list of numbers, that represents an input so similarity search can rank other inputs by how close their vectors are under a chosen measure.**

## What Closeness Measures

An embedding model maps text to a vector of a fixed length, called its *dimension*. A 1,536-dimensional vector has 1,536 coordinates. A single coordinate is not a feature you should interpret as “account number” or “security.” The model learns a representation in which relationships between whole vectors can be useful for a task such as search.

You compute one vector for the question and one for each candidate passage. A *similarity measure* assigns a score to each pair. Search returns the highest-scoring candidates, often called the *top k*, where `k` is the maximum number you requested. Making `k` larger lets the application receive more candidates, but it does not guarantee more hits or make any candidate more relevant.

```mermaid
flowchart TD
    A["Question text"] --> B["Question vector"]
    C["Passage texts"] --> D["Passage vectors"]
    B --> E["Cosine scoring"]
    D --> E
    E --> F["Top k passages"]
```
1. **Question text** goes through the embedding model to produce the **Question vector**.
2. **Passage texts** go through the compatible document-side embedding configuration to produce **Passage vectors**, which you can compute before any question arrives.
3. **Cosine scoring** compares the **Question vector** with each candidate in **Passage vectors** to rank the candidates by direction.
4. **Top k passages** are the texts associated with the best-ranked vectors, not an answer written by the model.

*Cosine similarity* is the dot product divided by the product of the two vector lengths. The dot product multiplies coordinates in matching positions and adds the products. The length is the square root of the sum of squared coordinates. For nonzero vectors, cosine similarity is mathematically between −1 and 1: `1` means the same direction, `0` means perpendicular directions, and `−1` means opposite directions. A score of `0.82` does not mean an 82% chance that the passage answers the question.

Two other common measures are *Euclidean distance*, the length of the straight line between two vectors, and *inner product*, another name for the dot product. For vectors normalized to length one, the dot product equals cosine similarity and squared Euclidean distance equals `2 - 2 * cosine`. All three then give the same ranking, apart from ties and rounding. Without normalization, vector length can change the ranking. Use the measure intended for your model and configure the database index to match it.

Here is a small reference implementation. Its inputs are deliberately two-dimensional so you can check the arithmetic. With the question vector `[1, 0]`, `[2, 0]` scores `1.0` and `[0, 1]` scores `0.0`. Real embeddings are larger, but the calculation is the same.

```java
package com.example.retrieval;

import java.util.Objects;

public final class CosineScores {

    private CosineScores() {
    }

    public static double similarity(float[] question, float[] passage) {
        Objects.requireNonNull(question, "question");
        Objects.requireNonNull(passage, "passage");
        if (question.length == 0 || question.length != passage.length) {
            throw new IllegalArgumentException("Vector dimensions must match and be positive");
        }

        double dotProduct = 0.0;
        double questionSquares = 0.0;
        double passageSquares = 0.0;
        for (int index = 0; index < question.length; index++) {
            double questionValue = question[index];
            double passageValue = passage[index];
            if (!Double.isFinite(questionValue) || !Double.isFinite(passageValue)) {
                throw new IllegalArgumentException("Vector coordinates must be finite");
            }
            dotProduct += questionValue * passageValue;
            questionSquares += questionValue * questionValue;
            passageSquares += passageValue * passageValue;
        }
        if (questionSquares == 0.0 || passageSquares == 0.0) {
            throw new IllegalArgumentException("Cosine similarity requires nonzero vectors");
        }
        return dotProduct / (Math.sqrt(questionSquares) * Math.sqrt(passageSquares));
    }
}
```

The dimension check catches a shape error, not a compatibility error. Two models can both produce 1,536 coordinates and assign different meanings to their geometry. Use a compatible query and document configuration. Some models prescribe different input prefixes for queries and passages; follow that pairing rather than assuming both sides must receive identical formatting. Treat the model, revision, dimension, and input formatting as part of the stored data’s identity.

**Key points**
- A vector’s dimension describes its shape, not which other vectors it can be compared with.
- Cosine measures direction; a cosine score is not a probability.
- Choose the similarity measure before choosing the database index.

## Put a Retrieval Boundary in Java

Keep retrieval callable without a chat model. A support search endpoint, a test, and a future RAG pipeline should all be able to ask the same retrieval component for passages. That boundary lets you tell whether the wrong runbook was retrieved or the right one was retrieved and then misread.

This example uses PostgreSQL with the `vector` extension, also known as pgvector, and OpenAI’s `text-embedding-3-small` model. In a Spring Boot Maven project, import the Spring AI bill of materials, or BOM, to align the Spring AI dependency versions. Add the model starter and vector store starter, plus the PostgreSQL JDBC driver.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-bom</artifactId>
            <version>2.1.0</version>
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

In `application.yml`, specify the provider, vector dimension, and distance measure. `HNSW` stands for *hierarchical navigable small world*, a graph index that speeds up nearest-neighbor search by exploring part of the graph rather than scoring every eligible row. It can miss a true nearest neighbor. `initialize-schema` is useful in a disposable development database; the database server must have pgvector available, and database setup must permit the required extension and schema operations. In production, manage those operations with migrations and keep them out of the application role.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/support
    username: ${SUPPORT_DB_USERNAME}
    password: ${SUPPORT_DB_PASSWORD}
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      embedding:
        options:
          model: text-embedding-3-small
    vectorstore:
      pgvector:
        dimensions: 1536
        distance-type: COSINE_DISTANCE
        index-type: HNSW
        initialize-schema: true
```

```mermaid
flowchart TD
    A["Runbook passage"] --> B["VectorStore add"]
    B --> C["Stored text, metadata, and vector"]
    D["Support question"] --> E["PassageSearch"]
    E --> F["VectorStore similaritySearch"]
    C --> F
    F --> G["Ranked passages"]
```
1. A **Runbook passage** goes to **VectorStore add**, which takes responsibility for obtaining its embedding and persisting the document.
2. **VectorStore add** produces **Stored text, metadata, and vector** so successful hits can return content and source information as well as a ranking.
3. A **Support question** goes to **PassageSearch**, where the application validates it and sets the search policy.
4. **PassageSearch** calls **VectorStore similaritySearch** with the question and the requested result limit.
5. **VectorStore similaritySearch** uses **Stored text, metadata, and vector** to find candidates by vector distance and recover their text.
6. **VectorStore similaritySearch** returns **Ranked passages** for inspection or use as context; it does not generate an answer.

Use Spring AI’s `Document` to hold passage text and metadata, meaning attributes such as a source path. This loader gives the passage a stable UUID so a rerun can target the same row rather than give the same passage a new identity.

```java
package com.example.retrieval;

import java.util.List;
import java.util.Map;

import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.stereotype.Component;

@Component
public final class RunbookLoader {

    private final VectorStore vectorStore;

    public RunbookLoader(VectorStore vectorStore) {
        this.vectorStore = vectorStore;
    }

    public void loadMaskingPassage() {
        Document passage = new Document(
                "7ab0f363-4f2b-4a33-93a0-520d4d675e07",
                "Masking account numbers: Replace every digit except the final four with asterisks.",
                Map.of("source", "runbooks/account-masking"));
        vectorStore.add(List.of(passage));
    }
}
```

Call `loadMaskingPassage()` from a controlled load job, not from each search request. To reproduce a ranking problem, keep the document set fixed while you vary the question or search configuration. Otherwise, a changed result might merely reflect changed content.

```java
package com.example.retrieval;

import java.util.List;

import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.SearchRequest;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.stereotype.Service;

@Service
public final class PassageSearch {

    private final VectorStore vectorStore;

    public PassageSearch(VectorStore vectorStore) {
        this.vectorStore = vectorStore;
    }

    public List<Document> find(String question) {
        if (question == null || question.isBlank()) {
            throw new IllegalArgumentException("Question must not be blank");
        }

        SearchRequest request = SearchRequest.builder()
                .query(question)
                .topK(5)
                .build(); // Start without an application-selected score cutoff.
        return vectorStore.similaritySearch(request);
    }
}
```

Five is a result budget for this example, not a quality target. You might receive fewer results than you request. A ranked list also does not guarantee that any result is worth using. Keep enough information about the query, sources, and configuration to decide how the caller should handle an empty or weak result.

**Key points**
- Load document vectors before serving queries; do not embed the corpus per request.
- Keep passage retrieval separate from answer generation so you can test its ranking.
- Set the model, dimension, and distance explicitly; treat `topK` as a limit.

## Under the Hood

At startup, Spring Boot auto-configuration makes beans available for the OpenAI `EmbeddingModel` and the pgvector implementation of `VectorStore`, `PgVectorStore`, in this setup. Spring injects the store into `RunbookLoader` and `PassageSearch`. The PostgreSQL connection is configured through a `DataSource`. With schema initialization enabled, the store can initialize its database objects. Starting the application does not embed your runbooks or run a search.

When `RunbookLoader` calls `add`, `PgVectorStore` obtains embeddings through the embedding model and writes passage IDs, text, metadata, and vectors to PostgreSQL. The model returns floating-point coordinates, represented in Spring AI’s embedding APIs as `float[]`. The write associates those coordinates with the text you want back. With an HNSW index on the table, PostgreSQL also maintains the index as rows change.

When `PassageSearch` calls `similaritySearch`, the path is different. It embeds the *question*, uses the resulting vector to query PostgreSQL, and returns the stored text from matching rows. It does not send all the stored passages to the embedding provider again.

```mermaid
sequenceDiagram
    participant App as Search
    participant Store as Store
    participant Model as Model
    participant API as Provider
    participant DB as Postgres
    App->>Store: Pass SearchRequest
    Store->>Model: Embed question
    Model->>API: Send embedding request
    API-->>Model: Return coordinates
    Model-->>Store: Return question vector
    Store->>DB: Run distance query
    DB-->>Store: Return ranked rows
    Store-->>App: Return documents
```
1. **Search**, the `PassageSearch` service, passes a `SearchRequest` to **Store**, the `PgVectorStore`, to specify the query and result limit.
2. **Store** asks **Model**, the `EmbeddingModel`, to embed the question so it can be compared against stored vectors.
3. **Model** sends an embedding request to **Provider**, the OpenAI endpoint, because the model runs remotely in this setup.
4. **Provider** returns coordinates to **Model**, which reads the embedding from the response.
5. **Model** returns the question vector to **Store** as a Java array of floating-point coordinates.
6. **Store** uses JDBC, Java’s database access API, to send a distance query to **Postgres** with the question vector and the search constraints.
7. **Postgres** returns ranked rows with the stored data and computed distances; the database does the candidate search, not the Java service.
8. **Store** maps the rows to documents and returns them to **Search**, which gives them to its caller without invoking a chat model.

For cosine distance, pgvector uses the `<=>` operator. Cosine distance is `1 - cosine similarity`, so smaller distances rank first. `PgVectorStore` converts the distance to a similarity score for returned documents. The ordering is easy to reverse by mistake: descending *similarity* and ascending *distance* describe the same ranking. The following query illustrates the ranking shape rather than reproducing Spring AI’s generated SQL byte for byte.

```sql
WITH input AS (
    SELECT embedding AS question_vector
    FROM vector_store
    WHERE id = '7ab0f363-4f2b-4a33-93a0-520d4d675e07'
)
SELECT candidate.id,
       candidate.content,
       1 - (candidate.embedding <=> input.question_vector) AS similarity
FROM vector_store AS candidate
CROSS JOIN input
ORDER BY candidate.embedding <=> input.question_vector
LIMIT 5;
```

This diagnostic query uses a stored passage as the probe so you can run it without an API key. Once that row exists, it should be a closest match to itself, up to rounding and possible ties. In the application, the probe is a question vector bound as a query parameter. The `ORDER BY` uses the distance operator directly in ascending order. Rewriting it as `ORDER BY 1 - distance DESC` is mathematically equivalent but does not give pgvector the same indexable ordering expression.

The PostgreSQL planner chooses how to execute the SQL. For a small table, it may read and score all eligible rows, then keep the best ones. That is an *exact search*: it evaluates the whole eligible set using the chosen measure. An HNSW search starts at the entry point in the highest layer that exists. If there are upper layers, it follows links toward closer vectors and descends to the base layer. There it maintains a bounded list of promising candidates, but it can visit more vectors than the list can hold. This is *approximate nearest-neighbor search*: less work, but no guarantee of returning the same IDs as exact search.

In this example the Java APIs are synchronous. The calling thread waits for the embedding response and then waits for JDBC. PostgreSQL executes the search in a server process. Putting the database on a separate machine or using an index does not make the Java call asynchronous. Making the index faster also does not remove the provider round trip. Measure those waits separately before deciding what to tune.

### See It Yourself

Set `org.springframework.jdbc.core.JdbcTemplate` to `DEBUG` in a development environment to see executed SQL statements. Break at `PgVectorStore.doSimilaritySearch` to watch the search request enter the implementation, then inspect the query vector and returned documents. Avoid logging real support questions, bound vectors, or retrieved passages just to inspect a plan.

In `psql`, prefix the diagnostic query with `EXPLAIN (ANALYZE, BUFFERS)` to execute it and inspect the plan and buffer activity. To measure the real retrieval shape, repeat with a concrete query vector and the same filters and limit as the application. Check whether the plan actually uses the vector index. A tiny example table is useful for following the SQL, not for proving the index helps.

**Key points**
- Startup wires the model and store; loading embeds passages; searching embeds the question.
- `<=>` orders cosine distance from small to large; similarity reverses that scale.
- The planner decides whether to use the index, and approximate search can miss exact neighbors.
- The synchronous search waits for both the model provider and the database.

## Where Retrieval Breaks Under Load

Treat an embedding model change as a data migration. Simply changing the model property is attractive because it is one line, and when the dimensions match the queries may still run. That makes the failure harder to spot: the application returns scores without an exception, but compares vectors from incompatible spaces. If you choose to cache query vectors, include the embedding configuration and input text in the cache key so the same problem does not survive a deployment in cache entries.

```mermaid
flowchart TD
    A["Live model and vectors"] --> B["Build new model and vectors"]
    B --> C["Compare on labeled questions"]
    C --> D{"Quality and latency acceptable"}
    D -->|Yes| E["Switch model and store together"]
    D -->|No| F["Keep live configuration"]
```
1. **Live model and vectors** remain paired while you **Build new model and vectors** in a separate store or table.
2. From **Build new model and vectors**, move to **Compare on labeled questions** once you can run each question against both configurations independently.
3. **Compare on labeled questions** supplies the retrieval and latency evidence for **Quality and latency acceptable**.
4. If **Quality and latency acceptable** is yes, **Switch model and store together** so no request compares a new question vector against old document vectors.
5. If **Quality and latency acceptable** is no, **Keep live configuration** while you investigate or discard the replacement.

```yaml
spring:
  ai:
    openai:
      embedding:
        options:
          model: text-embedding-3-large # Wrong: the live store still contains small-model vectors.
```

```yaml
spring:
  ai:
    openai:
      embedding:
        options:
          model: text-embedding-3-large
          dimensions: 1536
    vectorstore:
      pgvector:
        table-name: vector_store_v2 # Right: backfill with this configuration before cutover.
        dimensions: 1536
        distance-type: COSINE_DISTANCE
        index-type: HNSW
        initialize-schema: false
```

The wrong overlay changes the model without preparing the store. With the new model’s default dimensions it can fail at the database boundary; if you set matching dimensions but keep the old store, it can fail silently in the ranking instead. The right configuration asks for 1,536-dimensional outputs and points to a separately migrated table. Before cutover, backfill all active passages, catch up changes made during backfill, and retain the previous pair for rollback.

Filters make the speed and quality trade-off visible. A filter narrows the eligible rows, for example to a product version. In a typical filtered HNSW index scan, PostgreSQL can reject candidates after the index finds them. If only a few visited candidates meet the filter, a search for five results can return fewer than five even when more eligible rows exist. Search settings that explore more candidates can improve recall at the cost of CPU and latency. For a very small eligible set, exact search can be simpler and faster than exploring a largely irrelevant graph.

Compare approximate results against exact results on the same data and filter. *Recall at k against exact search* is the fraction of the exact top `k` IDs also returned by the approximate search, with ties handled consistently. This tells you how many exact neighbors the index still returns in its top `k`, not whether it returns them in the same order. It does not tell you whether either ranking answers the question. For that, label questions with acceptable source passages and measure how often at least one appears in the first `k` results.

```sql
BEGIN;
SET LOCAL enable_indexscan = off; -- Diagnostic baseline, not a production setting.
-- Run the same distance query with the same vector, filter, and limit.
-- Check EXPLAIN to confirm the baseline plan does not use the HNSW index.
ROLLBACK;
```

Backfill and live search can compete for provider capacity. If a provider slows down, requests spend longer waiting, request concurrency rises, and retries can add work right when the provider has the least room for it. Bound live concurrency and give backfill its own budget. Track provider latency, database latency, and result counts separately. Backfill can also consume CPU for index maintenance and compete with reads for database memory and I/O, so compare latency with and without a load job running.

Passage and embedding data both deserve protection. Limit which passages a caller can retrieve before sending results onward, and do not treat an application relevance filter as an authorization boundary by itself. Do not send text to a remote embedding service unless your data handling rules allow it. For routine diagnostics, source IDs and timings are usually more useful than full request text.

**Key points**
- Migrate the model and stored vectors as one versioned pair.
- Benchmark filtered queries, not just an unrestricted search on a warm database.
- Compare approximate results with exact neighbors and compare both with human relevance labels.
- Bound backfill and live traffic separately so slowdowns do not amplify themselves.

## What Embeddings and Similarity Search Are NOT

```mermaid
flowchart TD
    A["Search result"] --> B["Relevance needs evidence"]
    A --> C["Exact identifiers need exact matching"]
    A --> D["Answers need supported context"]
```
1. A **Search result** leads to **Relevance needs evidence** because a high position in the ranking is not proof that a passage answers the question.
2. A **Search result** leads to **Exact identifiers need exact matching** because neighboring vectors may represent text with different literal identifiers.
3. A **Search result** leads to **Answers need supported context** because ranking text is not the same operation as writing or verifying an answer.

### Not a Confidence Score

A global cutoff like `0.82` is not a meaningful default merely because the number looks high. The score distribution depends on the model, the questions, and the passages. A good passage for a terse query may score lower than a bad passage for a long query that shares its vocabulary. Compare cutoffs on labeled data, count both missed useful passages and admitted irrelevant ones, and decide which error the product can tolerate.

```java
package com.example.retrieval;

import org.springframework.ai.vectorstore.SearchRequest;

public final class ThresholdExample {

    private ThresholdExample() {
    }

    public static SearchRequest wrong(String question) {
        return SearchRequest.builder().query(question).topK(5)
                .similarityThreshold(0.82) // Wrong: no evidence supports this cutoff.
                .build();
    }

    public static SearchRequest forEvaluation(String question) {
        return SearchRequest.builder().query(question).topK(5)
                .build(); // Observe rankings before choosing a stricter cutoff.
    }
}
```

### Not an Exact Lookup

For `ERR-4102`, use a literal identifier when you have one. In a runbook catalog with an `error_code` column, bind the code to an equality query. Semantic search still helps when the question is “Why did my export stop after generating the report?” and the user does not know the code. Do not make the embedding carry an obligation that exact matching can satisfy directly.

```sql
SELECT source, body
FROM support_runbook
WHERE error_code = 'ERR-4102'; -- Match the identifier, not a similar description.
```

### Not an Answer or a Freshness Guarantee

Retrieval returns passages. It does not resolve disagreements between two runbooks, check that a procedure still applies, or prove the requested operation is allowed. Delete or replace superseded passages, preserve source and revision information, and keep the retrieved text visible to whoever diagnoses wrong answers. When there is no current, relevant passage, the caller needs a fallback such as asking which product version the user runs.

**Key points**
- Calibrate thresholds on labeled questions rather than reading probability into similarity.
- Use exact matching for identifiers whose characters matter.
- Return source information and handle missing or superseded evidence explicitly.

## Putting It All Together

Start with a small corpus of current support passages. Load them with stable IDs and the source attributes you need to explain a hit. For an initial quality check, choose questions where exact wording differs, questions that include a literal identifier, and questions your corpus cannot answer. Each exposes a different failure: missing related wording, confusing identifiers, or returning plausible but unsupported material.

```mermaid
flowchart TD
    A["Support question"] --> B{"Literal code present"}
    B -->|Yes| C["Exact runbook lookup"]
    B -->|No| D["Semantic passage search"]
    C --> E["Check source and relevance"]
    D --> E
    E -->|Usable evidence| F["Return sourced passages"]
    E -->|No usable evidence| G["Ask for clarification"]
```
1. A **Support question** reaches **Literal code present**, where the application checks for a recognized code format before choosing how to search.
2. If **Literal code present** is yes, **Exact runbook lookup** matches the code literally so a nearby identifier cannot outrank it.
3. If **Literal code present** is no, **Semantic passage search** uses the embedding model and vector store to find passages with related wording.
4. **Exact runbook lookup** and **Semantic passage search** both feed **Check source and relevance**, where the caller checks that the source is applicable and the passage actually helps.
5. With usable evidence, **Return sourced passages** makes the text and its origin available for display or later answer generation.
6. With no usable evidence, **Ask for clarification** gives the user a way to narrow the question instead of treating the nearest result as correct.

For the masking question, record the expected source `runbooks/account-masking`. For `ERR-4102`, record that `ERR-4103` is not an acceptable substitute. Include an unanswerable question so the team can check the fallback rather than congratulating the system for always returning five rows. Evaluate retrieval independently of how well an answer generator writes.

Use exact search first when the eligible corpus is small enough to meet the latency target. If you add HNSW, compare its results and latency with the exact baseline under representative concurrency and filters. Keep the simpler path if the index does not reduce meaningful latency or if its missed passages are too costly. The right question is not “Did we add vector search?” but “Can we find the right source, at the required latency, without pretending every query has an answer?”

**Key points**
- Choose literal or semantic search according to the evidence in the question.
- Establish relevance and latency baselines before paying for approximate indexing.
- Keep a no-evidence path and verify it with questions the corpus cannot answer.
