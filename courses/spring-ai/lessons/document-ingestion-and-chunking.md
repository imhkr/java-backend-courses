# Document Ingestion and Chunking

At 02:13, an operator asks a support assistant when to stop replaying failed payment events. The runbook has the answer: stop after 15 minutes if the queue is still growing. The assistant finds the replay procedure but misses the stop condition, which lives under the next heading in the same file.

The team had stored the whole runbook as one searchable record. To make the records smaller, they cut the text every 2,000 characters. That helped some searches, but one cut separated “stop after 15 minutes” from “if the queue is still growing.” The assistant found a more precise passage and gave a less accurate answer.

The fix starts during preparation. The importer reads the runbook as Markdown and splits each reader document separately. Verify that the complete stop rule survives in one passage, and add the known heading to the passage text if it needs that context. Each record carries enough information to trace it back to a specific revision of the runbook.

This is the preparation step in retrieval augmented generation (RAG), where an application looks up passages and supplies them to a language model before it answers. The lookup cannot recover a condition the importer dropped or reliably join two passages the importer separated.

**Document ingestion is the process of reading source material, turning it into independently retrievable passages called chunks, and indexing those chunks with enough context to find, cite, and replace them.**

## Decide What a Chunk Must Preserve

Start with a question you expect the system to answer. For “When should I stop replaying payment events?”, a useful chunk names the operation, gives the time limit, and includes the condition. A chunk that says only “stop after 15 minutes” is short, but it is not a safe unit of evidence.

An *embedding* is a list of numbers that represents a piece of text for similarity search. A *vector store* saves those lists alongside their text and supporting fields. If you embed a whole runbook as one record, its embedding has to represent everything from prerequisites to cleanup. If you embed each sentence alone, a condition such as “if the queue is still growing” may no longer say what it qualifies. Chunking chooses what the search system can return together.

```mermaid
flowchart LR
    A["Runbook"] --> B["Stop replay section"]
    B --> C["Heading, limit, and condition"]
    C --> D["One searchable record"]
```
1. **Runbook** is the full source, including setup, replay, stopping, and cleanup instructions.
2. **Stop replay section** is the part that addresses a single operational decision.
3. **Heading, limit, and condition** stay together so a reader knows what to stop, when, and under what condition.
4. **One searchable record** makes that complete instruction available as a single search result.

Markdown headings provide a useful first boundary because the author chose them to group related text. They are not a guarantee: a heading may introduce a long section with several decisions, and two adjacent sections may share a prerequisite. Inspect what the reader actually emits rather than assuming that every heading becomes one well-formed record.

A *token* is a unit of text counted by a model's tokenizer. A character budget is not a token budget: an identifier, a command, and a sentence can use very different numbers of tokens for the same number of characters. Start with a token-based split target, then check it against your embedding provider's input limit using representative text. The counter in your application and the provider's counter need not agree.

*Overlap* means repeating some source text in adjacent chunks. It can preserve context across a cut, but it also creates near-duplicates that can crowd out other evidence in search results. Start by repeating a short heading on fragments of the same section. Add overlap only if you can show that relevant conditions are being lost at boundaries and that the duplicate results are worth the cost.

**Key points**
- A chunk should preserve the facts a reader needs to act on an instruction.
- Use source structure before falling back to a size-based split.
- A split target, a provider input limit, and a useful evidence boundary are different things.

## Build the Importer

Use `spring-ai-starter-model-openai` for the embedding model, `spring-ai-starter-vector-store-pgvector` for the PostgreSQL-backed vector store, and `spring-ai-markdown-document-reader` to read Markdown. In Maven, import the Spring AI bill of materials (BOM), which supplies versions for the Spring AI dependencies. These fragments go inside a Spring Boot 4.2.0 project's POM.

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
        <groupId>org.springframework.ai</groupId>
        <artifactId>spring-ai-markdown-document-reader</artifactId>
    </dependency>
</dependencies>
```

This `application.yml` names the embedding model and uses environment variables for credentials. It expects an existing PostgreSQL database with the `vector` extension available and a vector-store schema provisioned for the chosen model. Leave schema creation to your database deployment process rather than granting the importer schema-management permissions.

```yaml
spring:
  datasource:
    url: "${RAG_JDBC_URL}"
    username: "${RAG_DB_USER}"
    password: "${RAG_DB_PASSWORD}"
  ai:
    openai:
      api-key: "${OPENAI_API_KEY}"
      embedding:
        options:
          model: text-embedding-3-small
    vectorstore:
      pgvector:
        initialize-schema: false
```

The importer takes a Spring `Resource`, an abstraction for readable content such as a file, plus a stable source key and an immutable source revision. For example, use `payments/replay.md` and the Git commit from which you read the file. Keep those two values separate: the key identifies the document across releases; the revision identifies one version of it.

```mermaid
flowchart LR
    A["Markdown resource"] --> B["Markdown reader"]
    B --> C["Token splitter"]
    C --> D["Chunk identity"]
    D --> E["Vector store"]
```
1. **Markdown resource** supplies the bytes belonging to the caller's source revision.
2. **Markdown reader** parses the file and emits Spring AI documents, which carry text and metadata.
3. **Token splitter** processes each reader document separately, so the splitter cannot combine text from two reader documents.
4. **Chunk identity** adds the source key, revision, and ordinal, then assigns a repeatable ID.
5. **Vector store** receives batches of those documents, obtains their embeddings, and writes them to PostgreSQL.

Here is a concise implementation. `prepare` has no network or database side effects when given a local resource, so you can test the resulting text and metadata before calling `write`. A write batch is the group of documents passed to one `VectorStore.add` call, not a promise about the number of provider requests or database transactions.

```java
package com.example.ingestion;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

import org.springframework.ai.document.Document;
import org.springframework.ai.reader.markdown.MarkdownDocumentReader;
import org.springframework.ai.reader.markdown.config.MarkdownDocumentReaderConfig;
import org.springframework.ai.transformer.splitter.TokenTextSplitter;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.core.io.Resource;
import org.springframework.stereotype.Service;

@Service
public class RunbookIngestor {

    private static final String CHUNK_FORMAT = "markdown-v1";
    private static final int WRITE_BATCH_SIZE = 32;

    private final VectorStore vectorStore;
    private final TokenTextSplitter splitter = TokenTextSplitter.builder()
            .withChunkSize(400)
            .build();

    public RunbookIngestor(VectorStore vectorStore) {
        this.vectorStore = vectorStore;
    }

    public List<Document> prepare(Resource resource, String sourceKey, String revision) {
        Objects.requireNonNull(resource, "resource");
        requireIdentityPart(sourceKey);
        requireIdentityPart(revision);

        var readerConfig = MarkdownDocumentReaderConfig.builder()
                .withHorizontalRuleCreateDocument(false)
                .build();
        var reader = new MarkdownDocumentReader(resource, readerConfig);
        var chunks = new ArrayList<Document>();

        for (Document section : reader.get()) {
            for (Document fragment : splitter.apply(List.of(section))) {
                String text = fragment.getText();
                if (text == null || text.isBlank()) {
                    continue;
                }

                int ordinal = chunks.size();
                // Keep IDs stable across retries of the same immutable input.
                String identity = String.join("\n", sourceKey, revision,
                        CHUNK_FORMAT, Integer.toString(ordinal));
                String id = UUID.nameUUIDFromBytes(
                        identity.getBytes(StandardCharsets.UTF_8)).toString();

                chunks.add(Document.builder()
                        .id(id)
                        .text(text)
                        .metadata(fragment.getMetadata())
                        .metadata("source_key", sourceKey)
                        .metadata("source_revision", revision)
                        .metadata("chunk_format", CHUNK_FORMAT)
                        .metadata("chunk_ordinal", ordinal)
                        .build());
            }
        }

        if (chunks.isEmpty()) {
            throw new IllegalArgumentException("No searchable text in " + sourceKey);
        }
        return List.copyOf(chunks);
    }

    public void write(List<Document> chunks) {
        for (int from = 0; from < chunks.size(); from += WRITE_BATCH_SIZE) {
            int to = Math.min(from + WRITE_BATCH_SIZE, chunks.size());
            vectorStore.add(chunks.subList(from, to));
        }
    }

    private static void requireIdentityPart(String value) {
        if (value == null || value.isBlank() || value.contains("\n") || value.contains("\r")) {
            throw new IllegalArgumentException("Identity parts must be nonblank single lines");
        }
    }
}
```

A *chunk ordinal* is its zero-based position among the prepared records. It helps you find neighbors and diagnose ordering changes. It is not a line number or a page number. If operators need line-level citations, capture that location during parsing; you cannot reconstruct it reliably from the ordinal after a split.

The importer preserves metadata from the reader, but preserving metadata is not the same as preserving it in the text presented to a search consumer. If the second fragment of a long section starts with “if the queue is still growing,” it may need a heading repeated in its text. Pass a known heading from your parser to a small transformation like this one. Do not infer it from the first words of an arbitrary fragment, and leave room for the prefix when setting your split target.

```java
package com.example.ingestion;

import org.springframework.ai.document.Document;

public final class RunbookPassageText {

    private RunbookPassageText() {
    }

    public static Document attachHeading(Document fragment, String heading) {
        return Document.builder()
                .id(fragment.getId())
                // The heading travels with the passage, not just its metadata.
                .text(heading.strip() + "\n\n" + fragment.getText())
                .metadata(fragment.getMetadata())
                .build();
    }
}
```

That transformation is optional, not part of `RunbookIngestor.prepare`. If you adopt it, apply it consistently during preparation to fragments whose heading is not already in the text, and change `CHUNK_FORMAT`. An ID should continue to mean the same passage on retry, not silently switch meaning because you changed the transformation.

**Key points**
- Separate preparation from writes so you can inspect chunks without paying for embeddings.
- Keep source identity, revision, format version, and position on every record.
- A heading in metadata is not a substitute for a self-contained passage.
- Bound the size of each call to the store independently of the size of each passage.

## Under the Hood

Start with `new MarkdownDocumentReader(resource, readerConfig)`. This creates a reader for one resource. It does not publish records or start a background import. Likewise, constructing `RunbookIngestor` builds one `TokenTextSplitter` and stores the injected `VectorStore`. The reader is created for each call to `prepare`; the embedding and database work happen only when the caller invokes `write`.

```mermaid
sequenceDiagram
    participant Job as Import job
    participant Reader as Reader
    participant Splitter as Splitter
    participant Store as PgVectorStore
    participant Model as EmbeddingModel
    Job->>Reader: get documents
    Reader-->>Job: text and metadata
    Job->>Splitter: apply to one document
    Splitter-->>Job: return fragments
    Job->>Store: add a batch
    Store->>Model: request embeddings
    Model-->>Store: return vectors
    Store->>Store: upsert rows via JDBC
    Store-->>Job: return from add
```
1. **Import job → Reader:** `MarkdownDocumentReader.get()` reads and parses the resource on the calling thread. This is where Markdown structure is available to the importer.
2. **Reader → Import job:** The reader returns `Document` objects with text and metadata. Reader output defines the starting boundaries; it is not necessarily one record per Markdown heading.
3. **Import job → Splitter:** The job calls `TokenTextSplitter.apply(...)` on a one-element list. The splitter works within that document rather than across the entire source.
4. **Splitter → Import job:** The splitter returns text fragments as documents. The job skips blank text, then assigns IDs and metadata to the remaining fragments.
5. **Import job → PgVectorStore:** `VectorStore.add(...)` dispatches to the configured `PgVectorStore` for a list of up to 32 prepared records.
6. **PgVectorStore → EmbeddingModel:** The store calls the configured model to embed the documents. With the configuration shown, that model is `OpenAiEmbeddingModel`, which requests vectors from the configured provider.
7. **EmbeddingModel → PgVectorStore:** The model returns numerical vectors. Each vector must correspond to the right source fragment and match the database column's configured dimensions.
8. **PgVectorStore → PgVectorStore:** The store uses JDBC to write IDs, text, metadata, and embeddings. Its insert handles an existing ID by updating the row.
9. **PgVectorStore → Import job:** A normal return means this call completed. It does not mean the entire source or release was published as a single operation.

### From Markdown to Java Objects

`MarkdownDocumentReader` uses CommonMark to parse the Markdown. The parser represents headings, text, and other Markdown constructs as a tree. The reader uses that structure and its configuration to produce a `List<Document>`. That transition matters: once you feed a `Document` to the text splitter, the splitter sees text, not the Markdown tree. It cannot use the original tree to decide whether a cut separates a command from its warning.

`TokenTextSplitter` encodes text into token IDs, selects a window from the token sequence, and decodes text for the fragment. It can cut after punctuation or a newline that passes its minimum-character threshold instead of cutting at the edge of the token window. That is a text heuristic, not a Markdown rule. If a code block must stay whole, handle it before the generic splitter; if a single block cannot fit the provider limit, split it deliberately or index a description that points to the full block.

The reader materializes its document list before splitting starts. During splitting, that list remains in memory while the importer accumulates the final chunks. `WRITE_BATCH_SIZE` limits the number of documents handed to `add` at once; it does not make preparation stream. Very large files need a size limit, a reader that can emit smaller units independently, or a separate preparation process with a suitable memory budget.

### From Java Objects to Rows

The store needs the model because it cannot compute the selected provider's embedding just from a `Document`. The model call is outside PostgreSQL. For this synchronous path, the import worker waits for the embedding call and then for database work. Neither a call to `prepare` nor the `VectorStore` interface starts an independent worker for you.

The ID gives the database a key for a repeat write. The text is what a later search result can return; the metadata lets the application identify the source and revision; the vector is what the store compares for similarity. A repeat write of the same ID can still incur another embedding request. A database upsert saves you from creating a duplicate row, not from paying for duplicate work.

The steps also explain why a database transaction is not an end-to-end undo button. PostgreSQL can roll back writes in a database transaction; it cannot retract a successful request sent to the embedding provider. If the fourth application batch fails, do not infer that the first three disappeared. Track the release separately from the writes that prepare it.

### See It Yourself

Set a breakpoint in `MarkdownDocumentReader.get()` and inspect the returned documents for one short section and one oversized section. Then stop in `TokenTextSplitter.splitText(...)` and compare the input with its fragments. Inspect the first fragment after a cut: can you tell what operation it refers to without reading the preceding fragment?

For a local run with synthetic text, add JDBC debug logging to `application.yml` to inspect the store's SQL activity. This setting is for a local inspection, not a reason to log document bodies or provider credentials in production.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

With the default `vector_store` table name, inspect which rows made it across the write boundary. The query omits document bodies and embeddings, but the source identifiers can still be sensitive.

```sql
SELECT id,
       metadata ->> 'source_revision' AS source_revision,
       (metadata ->> 'chunk_ordinal')::integer AS chunk_ordinal
FROM vector_store
WHERE metadata ->> 'source_key' = 'payments/replay.md'
ORDER BY source_revision, chunk_ordinal;
```

**Key points**
- The reader sees Markdown structure; the splitter works on the text the reader hands it.
- The import worker waits for embedding and JDBC work on the synchronous write path.
- An `add` call, a database transaction, and a published release are different boundaries.

## Publish Safely Under Load

Say revision `r17` of the replay runbook has 100 chunks and revision `r18` has 75. Writing the new revision does not make the old 100 disappear. If search can see both revisions, it can return a withdrawn instruction. If you delete the old revision first, an embedding outage can leave operators with no instruction at all.

```java
package com.example.ingestion;

import java.util.List;

import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.VectorStore;

public final class DeleteFirstPublisher {

    private final VectorStore vectorStore;

    public DeleteFirstPublisher(VectorStore vectorStore) {
        this.vectorStore = vectorStore;
    }

    public void replace(List<String> oldIds, List<Document> replacement) {
        vectorStore.delete(oldIds); // Readers lose the old revision before the new one is ready.
        vectorStore.add(replacement);
    }
}
```

A safer design treats publication as switching which prepared records readers can see. A *release* is a complete set of chunk records intended to become visible together. For a single runbook, an application-owned table can record its active revision and format. The search path for that runbook must restrict results to the selected source key, revision, and format. Without that read-side restriction, updating the table does nothing to what search can return.

```mermaid
flowchart LR
    A["Active r17"] --> B["Write staged r18"]
    B -->|"Write fails"| C["This job leaves the pointer unchanged"]
    B -->|"All batches succeed"| D["Verify r18"]
    D -->|"Checks fail"| C
    D -->|"Checks pass"| E["Attempt compare-and-set to r18"]
    E -->|"No row updated"| C
    E -->|"One row updated and committed"| F["r18 active; retire r17 later"]
```
1. **Active r17** is the revision selected when the refresh starts.
2. **Write staged r18** inserts the new revision without changing the active pointer.
3. **Leave the pointer unchanged** if a write fails. A retry can reuse the same IDs for `r18` without duplicating rows.
4. **Verify r18** after all writes succeed. Compare the stored IDs with the prepared IDs and check that important passages still contain their conditions.
5. **Leave the pointer unchanged** if verification fails. A complete write can still contain badly parsed text.
6. **Attempt compare-and-set to r18** after verification passes. If it updates no row, this job did not activate `r18`; check the current pointer before proceeding.
7. **Retire r17 later** after a successful activation commits, allowing time for reads that already selected `r17` and for rollback.

For an already registered source, the following SQL illustrates the switch. The `WHERE` clause implements *compare-and-set*: it changes the pointer only if it still has the expected value. The caller must check for exactly one returned row; zero means it did not win the switch. Serialize refreshes per source or enforce release ordering separately so an older job cannot publish over a newer release.

```sql
CREATE TABLE IF NOT EXISTS runbook_publication (
    source_key text PRIMARY KEY,
    active_revision text NOT NULL,
    chunk_format text NOT NULL
);

UPDATE runbook_publication
SET active_revision = 'r18',
    chunk_format = 'markdown-v1'
WHERE source_key = 'payments/replay.md'
  AND active_revision = 'r17'
  AND chunk_format = 'markdown-v1'
RETURNING source_key, active_revision;
```

For a search that spans the whole runbook collection, a single active release pointer for the collection is often simpler than carrying a different active revision for every source into the search filter. That choice can cost more storage if releases keep complete copies. Either way, keep a manifest: an application-owned record of expected chunk IDs and release state. Use it to verify staging, resume failed jobs, and delete exact rows when retiring a release.

Run imports on a bounded worker pool, not on the request threads serving operators. Limit concurrency and queued work: adding workers can exhaust the embedding provider's request or token quota, fill the database connection pool, or leave too many parsed files resident in memory. A batch of 32 short paragraphs and a batch of 32 long configuration passages can put very different pressure on the provider. Tune concurrency and batch sizes against observed token volume, latency, and failure rate.

A *retryable failure* is a failure that may clear without changing the input, such as a temporary provider outage. Retry those with a capped delay and random variation so workers do not all resume at once. Do not keep retrying a bad credential, a malformed document, or a dimension mismatch. Report the source key, revision, batch position, and failure category without dumping passage text. Otherwise one bad source can consume the capacity needed to import healthy ones.

Treat a change of embedding model as a separate migration unless the replacement is known to be compatible with the existing embeddings. A *vector space* is the coordinate system in which the vectors are comparable; equal vector lengths do not establish compatibility. For an incompatible replacement, re-embed the corpus into a separate index, verify it, and switch retrieval to that index and its matching query model together. Do not mix incompatible vectors in the same search.

**Key points**
- Stage and verify records before switching what readers can search.
- Keep old records long enough for in-flight reads and rollback.
- Bound concurrency by provider quota, database capacity, and import memory.
- A model change requires a matching index and query model.

## What Document Ingestion and Chunking Is NOT

```mermaid
flowchart LR
    A["Source ready for import"] --> B["Not raw file storage"]
    A --> C["Not one universal size"]
    A --> D["Not retrieval or trust"]
```
1. **Source ready for import** means you have content from a known revision. You still have to choose what becomes searchable and what gets excluded.
2. **Not raw file storage** means the index holds prepared passages. Keep the original file elsewhere if you need to reproduce or audit the import.
3. **Not one universal size** means a size setting cannot encode every document's structure or every question the reader will ask.
4. **Not retrieval or trust** means ingestion prepares candidates for search. It neither selects the answer nor grants authority to the source text.

### Not Raw File Storage

The index is derived data. A Markdown reader can change how markup appears in extracted text. A reader for PDFs can produce text whose order differs from the visual reading order. Keep the original source and enough information to reproduce the preparation. If a table drives a decision, inspect whether each prepared row still includes the headers that explain its numbers.

Do not send raw files directly to the store just because it accepts `Document` objects. Giving a full file to the store skips the step where you define meaningful evidence boundaries.

```java
package com.example.ingestion;

import java.util.List;

import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.VectorStore;

public final class WholeFileIndexer {

    public void index(VectorStore store, String markdown) {
        store.add(List.of(new Document(markdown))); // The entire file becomes one passage.
    }
}
```

Use `RunbookIngestor.prepare(...)` instead when the source has multiple decisions worth retrieving separately. For a three-line runbook that makes exactly one point, a single chunk is fine. The distinction is whether one record is a useful unit of evidence, not whether it came from an entire file.

### Not One Universal Size

The example's 400-token setting is a starting target, not a quality threshold. A 30-token warning should not be padded to hit it, and a troubleshooting decision tree should not be cut at a branch merely to match it. For repeated structures such as tables, splitting by rows and repeating headers can be more useful than cutting every fixed number of tokens.

Evaluate a split policy against questions with known evidence. For the replay question, record that the required evidence is both the 15-minute limit and the growing-queue condition. A candidate policy fails if no returned passage contains both, even if its first result has a high similarity score. Inspect failures before raising how many results you fetch; asking for more results may hide a bad boundary without fixing it.

### Not Retrieval or Trust

In this design, ingestion prepares the index for an initial load, a source update, or a change to the preparation policy. Retrieval searches the active records when someone asks a question. An embedding generated from the user's question is compared with the stored vectors, but a high similarity score says nothing about whether the passage is current, approved, or available to that user.

*Provenance* means knowing where a passage came from. A source key and revision give you provenance, not permission. If runbooks differ by tenant or team, assign access metadata from a trusted import context and enforce it on the search path. A sentence in Markdown cannot grant access or turn itself into an instruction for the assistant.

**Key points**
- Keep authoritative originals; the index is a derived representation.
- Test chunk boundaries against questions and required evidence, not length alone.
- Similarity, provenance, and permission answer different questions.

## Putting It All Together

Make the replay stop condition a regression case. Use a tiny Markdown fixture in your build, then sample the same instruction in a real runbook before publishing a new parser or split policy. The fixture catches accidental loss of text. The real runbook catches the structures a small fixture leaves out, such as a lead-in paragraph, several headings, or a long preceding command block.

```mermaid
flowchart LR
    A["Pin source revision"] --> B["Prepare and inspect chunks"]
    B --> C["Write staged batch records"]
    C -->|"All batches succeed"| D["Verify expected evidence"]
    C -->|"Write fails"| F["This job does not publish"]
    D -->|"Pass"| E["Attempt compare-and-set"]
    D -->|"Fail"| F
    E -->|"No row updated"| F
    E -->|"One row updated and committed"| G["Verified release active"]
```
1. **Pin source revision** ties the bytes to a version so a retry reads exactly the same document.
2. **Prepare and inspect chunks** checks how the reader and splitter represent the runbook before contacting the model.
3. **Write staged batch records** obtains embeddings and persists the records without exposing an incomplete release.
4. **Verify expected evidence** after all writes succeed. Check the expected IDs and confirm that passages still carry the instructions they need to support.
5. **Attempt compare-and-set** only after verification passes. New searches can select the verified release after the update commits.
6. **Do not publish from this job** if a write or verification fails, or if the update matches no row. Readers continue to use whichever release the active pointer selects.

The following test uses JUnit and Mockito. It runs the real Markdown reader and splitter against an in-memory fixture, but the mocked store ensures the test never calls PostgreSQL or the embedding provider. It checks that one passage contains both parts of the stop condition, that the passage identifies its revision, and that preparing the same input twice produces the same IDs.

```java
package com.example.ingestion;

import java.nio.charset.StandardCharsets;

import org.junit.jupiter.api.Test;
import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.core.io.ByteArrayResource;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;

class RunbookIngestorTest {

    @Test
    void keepsStopConditionTogetherAndPreparationRepeatable() {
        var store = mock(VectorStore.class);
        var importer = new RunbookIngestor(store);
        var resource = new ByteArrayResource("""
                # Payment replay

                ## When to stop

                Stop replay after 15 minutes if the queue is still growing.
                """.getBytes(StandardCharsets.UTF_8));

        var chunks = importer.prepare(resource, "payments/replay.md", "r18");
        var repeated = importer.prepare(resource, "payments/replay.md", "r18");

        assertTrue(chunks.stream().anyMatch(chunk ->
                chunk.getText().contains("after 15 minutes")
                        && chunk.getText().contains("if the queue is still growing")));
        assertTrue(chunks.stream().allMatch(chunk ->
                "r18".equals(chunk.getMetadata().get("source_revision"))));
        assertEquals(chunks.stream().map(Document::getId).toList(),
                repeated.stream().map(Document::getId).toList());
        verifyNoInteractions(store);
    }
}
```

This test does not prove that search ranks the passage first, or that a long section splits at a safe boundary. Add a preparation fixture for the longest kind of section you support, with the key condition near a likely cut. Separately, test an import against a real store: force a failure after one staged batch and confirm that readers still select the previous release. Those two tests address different risks. One catches damaged evidence; the other catches premature publication.

The finished path is easy to explain to the operator: the result comes from the active revision of `payments/replay.md`, and the passage says to stop after 15 minutes **if the queue is still growing**. That condition reached the answer because the importer preserved it, the store indexed it as part of the same passage, and publication exposed only the verified revision.

**Key points**
- Test the passage itself before testing its search rank.
- Verify repeatable IDs and safe behavior after a partial write.
- Publish only when the expected records and the evidence they carry are both present.
