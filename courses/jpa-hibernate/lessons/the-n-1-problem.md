# The N+1 Problem

Your blog has an admin page that lists authors and the titles of their posts. With three authors in development, the service looks harmless: get the authors, loop over them, and read each author's posts.

In production, the same page takes seconds. The database log shows no slow statement. It shows something easier to miss: the same fast statement runs again and again, with a different author ID each time.

Each execution still sends a request to the database and waits for its response. With two thousand authors, the application can do that two thousand times before sending the page. A faster lookup helps each trip; it does not remove the trips.

You change the page to select ten author IDs, then load those authors and their posts together. The Java loop stays. What changes is when the data arrives: the loop reads posts already in memory instead of asking the database for them one author at a time.

**The N+1 problem is a data access pattern in which one query retrieves a list of N items, then up to N additional queries retrieve related data one item at a time.**

## Make the Extra Queries Visible

An *entity* is a Java object Hibernate maps to stored data. An `Author` maps to an author row, and a `Post` maps to a post row. Their *association* is the relationship between those objects: a post holds an author reference, and an author has a collection of posts. The database stores the relationship as `author_id` on the post row. In the Java mapping, `mappedBy = "author"` tells Hibernate that `Post.author` provides that link.

A *fetch plan* describes which related objects to load and how the provider obtains them. A lazy association can be loaded on demand rather than as part of the initial result. `@OneToMany` defaults to lazy loading; `@ManyToOne` defaults to eager loading, so the example explicitly makes `Post.author` lazy.

Use `spring-boot-starter-data-jpa` and a database driver, such as `com.h2database:h2` at runtime for a local reproduction. Put each public type in its own file. The application entry point lets Spring Boot discover the entities and services in `com.example.blog`.

```java
package com.example.blog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class BlogApplication {

    public static void main(String[] args) {
        SpringApplication.run(BlogApplication.class, args);
    }
}
```

```java
package com.example.blog;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import java.util.ArrayList;
import java.util.List;

@Entity
public class Author {

    @Id
    @GeneratedValue
    private Long id;

    private String name;

    @OneToMany(mappedBy = "author")
    private List<Post> posts = new ArrayList<>();

    protected Author() {
    }

    public Author(String name) {
        this.name = name;
    }

    public String getName() {
        return name;
    }

    public List<Post> getPosts() {
        return posts;
    }
}
```

```java
package com.example.blog;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.ManyToOne;

@Entity
public class Post {

    @Id
    @GeneratedValue
    private Long id;

    private String title;

    @ManyToOne(fetch = FetchType.LAZY)
    private Author author;

    protected Post() {
    }

    public Post(String title, Author author) {
        this.title = title;
        this.author = author;
    }

    public String getTitle() {
        return title;
    }
}
```

`EntityManager` is the Jakarta Persistence interface for issuing queries and working with entities. The query below uses JPQL, a language that names Java entities and their attributes instead of SQL tables and columns. When another bean calls the `@Transactional` method through Spring's proxy, Spring starts a transaction if none exists or joins the existing one under the default `REQUIRED` propagation. The transaction-associated persistence context tracks the entities and lets Hibernate load their collections while the method builds its result.

```java
package com.example.blog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PerAuthorQueryService {

    private final EntityManager entityManager;

    public PerAuthorQueryService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<String> summaries() {
        List<Author> authors = entityManager.createQuery("""
                select author from Author author order by author.id
                """, Author.class).getResultList();

        return authors.stream()
                .map(author -> author.getName() + ": "
                        + author.getPosts().stream() // Traversal can issue SQL here.
                                .map(Post::getTitle)
                                .toList())
                .toList();
    }
}
```

```mermaid
flowchart LR
    A["Author query"] --> B["Ana, Ben, Chi"]
    B --> C["Ana posts query"]
    B --> D["Ben posts query"]
    B --> E["Chi posts query"]
    C --> F["Three summary strings"]
    D --> F
    E --> F
```
1. `Author query` selects author rows and returns `Ana, Ben, Chi`, in ID order for this fixture.
2. The stream consumes Ana's collection first. `Ana posts query` asks for rows whose `author_id` matches Ana.
3. The stream then consumes Ben's collection. `Ben posts query` runs the same SQL with Ben's ID.
4. Finally, `Chi posts query` uses Chi's ID. It runs even if Chi has no posts: Hibernate has to determine that her collection is empty.
5. The three lookups contribute to `Three summary strings`. The branches show one lookup per author, not three parallel tasks.

With a fresh load, no batch fetching, and no cache supplying those collections, the SQL has this shape. The question marks are parameters; the bound ID changes each time.

```sql
select id, name from author order by id;
select author_id, id, title from post where author_id = ?;
select author_id, id, title from post where author_id = ?;
select author_id, id, title from post where author_id = ?;
```

The Java method is not slow because it has a loop. It is slow because loop iterations can perform blocking database calls. Removing the stream in favor of a `for` loop leaves the statement count unchanged. Removing the loop altogether would hide the cost by dropping a feature the page needs.

**Key points**
- Count SQL executions, not the number of query strings in your source.
- A collection with no children can still cost one select.
- A transaction lets lazy loading work; it does not combine separate loads.

## Under the Hood

Start with `author.getPosts().stream()`. That line sits at the boundary between two jobs: the JPQL query loads the authors, and then Java traverses each author's collection. To see why the second job can execute SQL, follow what Hibernate built before the method ran.

At startup, Hibernate reads the entity mappings when it builds its `SessionFactory`, the shared factory for Hibernate sessions. It prepares the mapping information needed to materialize an `Author` and load the `Author.posts` collection by its owner key. For this mapping, that key is the author's primary key, which the collection load matches against `post.author_id`. Startup does not load an author's posts or decide how many authors this call will return.

At run time, Spring's `JpaTransactionManager` makes a transaction-scoped `EntityManager` available to the calling thread. The injected reference delegates to it. Hibernate's implementation is a `Session`, and its *persistence context* is the in-memory state that tracks the entities and collections associated with that session. Among other things, it keeps an identity map: within one context, rows for the same entity type and ID resolve to the same managed Java object.

```mermaid
sequenceDiagram
    participant A as Service
    participant H as Session
    participant B as Bag
    participant J as JDBC
    participant D as DB
    A->>H: Run author JPQL
    H->>J: Execute author select
    J->>D: Send author SQL
    D-->>J: Author rows
    J-->>H: Author result set
    H-->>A: Authors with lazy bags
    loop For each uninitialized bag
        A->>B: Traverse posts
        B->>H: Initialize collection
        H->>J: Execute posts select
        J->>D: Send SQL with author ID
        D-->>J: Post rows or none
        J-->>H: Post result set
        H-->>B: Populate and mark loaded
        B-->>A: Iterate loaded posts
    end
```
1. `Service` calls `getResultList()` on the author query. `Session` interprets the JPQL using the mappings and obtains an SQL execution plan. The query text names `Author`; it does not ask for posts.
2. `Session` uses `JDBC`, Java's database access API, to execute the author select. `JDBC` sends it to `DB` over the connection.
3. `DB` returns author rows. `JDBC` exposes them as a `ResultSet`, which `Session` consumes to resolve the author identities and fill their mapped fields.
4. `Session` returns the authors to `Service`. Each author's posts field holds a lazy `Bag`: for this unordered `List` mapping, Hibernate's `PersistentBag` represents a collection that allows duplicates. The wrapper exists before its contents are loaded.
5. For each uninitialized `Bag` the service traverses, the wrapper asks `Session` to initialize the collection. The plain `getPosts()` in this example returns the wrapper; traversing it is what needs its contents.
6. `Session` runs the collection select through `JDBC`. `JDBC` sends `DB` the SQL and the ID of that collection's owner. `DB` returns the matching post rows, or none, and `JDBC` exposes the result to `Session`.
7. `Session` resolves the post entities, fills the `Bag`, and marks it initialized. The `Bag` can now supply its contents to `Service`. Another traversal of the same initialized collection in that context does not issue the select again.

The persistence context tracks collections separately from entity identities. Having Ana's `Author` in the identity map does not tell Hibernate which posts belong to Ana or whether it has loaded them all. The tracked collection has a mapping identity, `Author.posts`, and an owner key, Ana's ID. Until it is initialized, Hibernate cannot treat it as empty or complete.

The concrete handoff is from Hibernate's collection wrapper, through `AbstractPersistentCollection`, to the session. Hibernate processes an `InitializeCollectionEvent`; `DefaultInitializeCollectionEventListener` handles that event and can invoke the mapped collection's loader when the data is not already available. With batching off, the loader handles the requested owner. Reusing the same SQL shape or query plan saves preparation work; it does not cache the result rows for the next author ID.

This is synchronous work in the example. The calling thread consumes a sequential stream and waits for each JDBC execution before continuing. Hibernate's session is not thread-safe. Do not introduce a parallel stream to try to turn these selects into concurrent work on the same session. The goal is to stop issuing them separately, not to make them compete for connections.

### See It Yourself

Use this `application.yml` only against a disposable local database. `create-drop` creates and drops the schema; it is not a production schema policy. Open Session in View keeps persistence access available during web response handling; turning it off makes this example's transaction the boundary where the data is read. Leave batch fetching off while reproducing the problem.

```yaml
spring:
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: create-drop # Disposable database only.
    properties:
      hibernate:
        generate_statistics: true

logging:
  level:
    org.hibernate.SQL: debug
    org.hibernate.orm.jdbc.bind: trace # Can expose parameter values.
```

Invoke `summaries()` with the three authors committed in a separate transaction. Set a breakpoint in `DefaultInitializeCollectionEventListener.onInitializeCollection`. The root select should already be in the log when the first traversal reaches the breakpoint. Continue through the three loads and compare their bound IDs. As a control, change the transformation to use only `author.getName()`. The author select remains, but the three collection selects disappear. Disable bind tracing after the experiment; real parameter values can contain confidential data.

**Key points**
- Hibernate builds mapping metadata at startup; it loads these rows during the service call.
- An entity in the persistence context is not proof that its collections are initialized.
- The repeated selects run serially on the calling thread in this example.

## Choose a Query for the Work

The right fix depends on what the caller needs. A *fetch join* tells Hibernate to load a mapped association as part of a JPQL query's result. Use one when the caller needs entities with a collection and you can bound the amount of data returned. A *projection* returns selected values rather than managed entities. Use one when those values are the result, not just an intermediate step toward editing an entity.

```mermaid
flowchart TD
    A["What must this screen return?"]
    A -- "Authors with titles" --> B["Fetch one posts collection"]
    A -- "Only names and counts" --> C["Project grouped values"]
    B --> D["Joined rows build entities"]
    C --> E["One count record per author"]
```
1. `What must this screen return?` asks you to start with the response, not the mapping defaults.
2. The `Authors with titles` branch takes `Fetch one posts collection`. The select includes the author and the rows needed to populate that association.
3. `Joined rows build entities`: Hibernate resolves repeated author IDs to the same managed author, populates the collection, and returns each author once for this fetch join.
4. The `Only names and counts` branch takes `Project grouped values`. The database groups post rows by author and computes each count.
5. `One count record per author` is the final shape on that branch. No managed collection is involved, so building the response cannot initialize one.

Here's the direct comparison with the original service. Keep this unpaged method for a bounded use case, such as an export of a small, known set. For the admin page, use the paged version in the next section.

```java
package com.example.blog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class JoinedAuthorService {

    private final EntityManager entityManager;

    public JoinedAuthorService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<String> summaries() {
        List<Author> authors = entityManager.createQuery("""
                select author from Author author
                left join fetch author.posts
                order by author.id
                """, Author.class).getResultList(); // Initializes posts in this select.

        return authors.stream()
                .map(author -> author.getName() + ": "
                        + author.getPosts().stream().map(Post::getTitle).toList())
                .toList();
    }
}
```

`left join fetch` retains authors who have no posts; an inner `join fetch` drops them. The SQL returns one row per matching post, plus one row with null post columns for each author with no posts. The database repeats the author columns on each matching row. Hibernate removes duplicate root authors from this entity result, so you do not need JPQL `distinct` just to deduplicate the authors.

A Spring Data JPA *entity graph* expresses which associations to load separately from the JPQL or derived query. For example, `@EntityGraph(attributePaths = "posts")` on a repository method can give this mapping a similar joined SQL shape. The annotation describes what to fetch, not a portable promise about SQL statement count. Read the SQL before assuming the graph changed the cost.

If the product changes the page to show counts, fetching post titles wastes work. A projection can use a *data transfer object*, a plain value intended to carry the result. JPQL can call the record constructor with the author name and the aggregate count. The left join retains authors with zero posts, and `count(post.id)` ignores the null child ID on those rows.

```java
package com.example.blog;

public record AuthorPostCount(String name, long postCount) {
}
```

```java
package com.example.blog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AuthorCountService {

    private final EntityManager entityManager;

    public AuthorCountService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<AuthorPostCount> counts() {
        return entityManager.createQuery("""
                select new com.example.blog.AuthorPostCount(author.name, count(post.id))
                from Author author
                left join author.posts post
                group by author.id, author.name
                order by author.id
                """, AuthorPostCount.class).getResultList(); // No Post entities loaded.
    }
}
```

The projection still asks the database to examine the rows needed for the count. It saves transferring and materializing each post in Java; it does not make aggregation free. It also solves a different requirement from the titles page. Do not substitute an aggregate when the caller actually needs individual children.

**Key points**
- Keep `left` in the fetch join when parents with no children belong in the result.
- One SQL statement can still return many rows with repeated parent columns.
- Choose a projection when the caller needs selected values rather than managed state.

## Bound the Cost in Production

Pagination selects a slice of an ordered result. The admin page wants ten authors, not ten joined rows. An author with ten posts can occupy ten rows on its own; cutting the joined rows at ten could return only that author and could even truncate a collection.

The tempting version puts the limit and collection fetch on the same query:

```java
package com.example.blog;

import jakarta.persistence.EntityManager;
import java.util.List;

public class DirectFetchPageQuery {

    private final EntityManager entityManager;

    public DirectFetchPageQuery(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public List<Author> firstPage() {
        return entityManager.createQuery("""
                select author from Author author
                left join fetch author.posts
                order by author.id
                """, Author.class)
                .setFirstResult(0)
                .setMaxResults(10) // Limit and collection fetch share one query.
                .getResultList();
    }
}
```

Historically, Hibernate could read every matching joined row and apply the limit in memory. Hibernate 7.4 can instead place the limit on the parent selection in SQL on databases that support that form. There is still a failure mode in 7.4: if the same JPQL has already run unpaged, a later paged invocation can reuse unlimited SQL and silently return all authors. Testing only the paged invocation on a fresh application can miss it. If you depend on this form, exercise the unpaged call first, then test a page with a nonzero offset and assert the exact IDs as well as the size.

Use two statements when you want a page of complete collections without putting a limit and a collection fetch on the same query. First select IDs in a stable order. Then fetch those authors and their posts, without applying a limit to the joined rows.

```mermaid
flowchart LR
    A["Page of 10 author IDs"] --> B{"Any IDs?"}
    B -- "No" --> C["Return empty page"]
    B -- "Yes" --> D["Fetch authors and posts by ID"]
    D --> E["Build summaries in ID order"]
```
1. `Page of 10 author IDs` applies the offset and limit to a query that returns one row per author, without joining posts. It can return fewer than ten IDs.
2. `Any IDs?` checks that first result before building the fetch query.
3. `No` goes to `Return empty page`: there is nothing to fetch, so no second statement is needed.
4. `Yes` goes to `Fetch authors and posts by ID`: the second select restricts the author side by the IDs already chosen and fetches complete collections.
5. `Build summaries in ID order` uses the second query's explicit ordering. An `in` predicate filters by membership; the input ID list does not order the result.

```java
package com.example.blog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AuthorPageService {

    private final EntityManager entityManager;

    public AuthorPageService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<String> summaries(int offset) {
        List<Long> ids = entityManager.createQuery("""
                select author.id from Author author order by author.id
                """, Long.class)
                .setFirstResult(offset)
                .setMaxResults(10) // The database limits author rows only.
                .getResultList();

        if (ids.isEmpty()) {
            return List.of();
        }

        return entityManager.createQuery("""
                select author from Author author
                left join fetch author.posts
                where author.id in :ids
                order by author.id
                """, Author.class)
                .setParameter("ids", ids)
                .getResultList()
                .stream()
                .map(author -> author.getName() + ": "
                        + author.getPosts().stream().map(Post::getTitle).toList())
                .toList();
    }
}
```

Two statements do not automatically mean one snapshot, the set of committed data visible to a query. At PostgreSQL's default `READ COMMITTED` isolation, the second statement can see changes committed after the first; an author deleted in between can yield a shorter page. For a view that requires both statements to see the same snapshot, choose transaction isolation deliberately rather than relying on `readOnly = true`.

The ID query bounds parents, not posts. If one author has a very large collection, a ten-author page can still allocate and transfer too much. Show a count or page the posts separately if the interface does not need every title at once. Also watch for joining two independent collections: if one author has 20 posts and 30 other children, the database can emit 600 combinations for that author. Hibernate refuses to fetch two bags together with `MultipleBagFetchException`. Switching one or both to sets as needed to avoid the exception does not remove the combinations.

*Batch fetching* means loading associations for a group of owners in one select. It works with a plain paged author query because the limit stays on the author rows. When the first collection is touched, Hibernate can include other eligible, uninitialized collections of the same role from the session. This avoids repeating the author columns on every post row, at the cost of one or more additional statements and possibly loading collections the caller never uses.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        default_batch_fetch_size: 50 # Set only after measuring representative pages.
```

With 120 authors loaded together, collections eligible for batching, and a batch size of 50, expect one author query and three post queries in this example. The child SQL can use an `in (...)` restriction on H2 or an array parameter with `= any (?)` on PostgreSQL. Actual query counts depend on what is already in the persistence context and in what order the caller traverses the collections. Batch fetching is a useful fallback, not a per-endpoint statement budget by itself.

**Key points**
- Page author IDs first, or page plain authors and batch-fetch their collections.
- A bounded parent page does not bound the number of children.
- Verify collection-fetch pagination with both unpaged and paged calls if you rely on it.

## What the N+1 Problem Is NOT

```mermaid
flowchart LR
    A["Repeated related selects"]
    A --> B["Not fixed by eager mapping"]
    A --> C["Not fixed by one giant join"]
    A --> D["Not fixed by a warm cache"]
```
1. `Repeated related selects` is the symptom. Find which query produces the parent list and which association produces the repeated work.
2. `Not fixed by eager mapping` means earlier loading does not necessarily mean joined loading.
3. `Not fixed by one giant join` means eliminating round trips can make the result set much larger than the caller needs.
4. `Not fixed by a warm cache` means a cheap repeat request does not tell you what happens when the data is absent from the cache.

### Not a reason to make everything eager

*Eager* means the provider is required to load the association, not that it must join the association into the original SQL. Remove `fetch = FetchType.LAZY` from `Post.author`, then run `select post from Post post`. Hibernate can satisfy the eager requirement with secondary author selects even if the caller never reads `post.getAuthor()`. Distinct missing author IDs matter here: many posts sharing one author can reuse that managed author. Keep the lazy mapping and ask for authors explicitly when the post query needs them.

### Not a requirement to use one statement

A single wide join may trade a handful of round trips for a much larger result set. That adds database work, network traffic, and object assembly on the application side. Two focused statements can be cheaper, especially when you page the roots or read multiple collections. Judge by both the number of statements and the amount of data each returns.

### Not a problem a cache reliably removes

A cache stores data for reuse. The persistence context already reuses a managed entity within the session; an optional second-level cache can reuse configured data across sessions. Cache hits can hide some repeated loads. If the fetch plan still relies on separate loads, misses after a cold start, eviction, or access to uncached IDs can expose that cost again. Fix the cold path first, then measure what cache reuse adds.

**Key points**
- Eager loading is a timing requirement, not a SQL join instruction.
- Statement count and result-set size measure different things.
- Verify the fetch plan without depending on cache hits.

## Putting It All Together

Turn the incident into a test that checks both behavior and cost. Use `spring-boot-starter-data-jpa-test` in test scope, the local `application.yml` with Hibernate statistics enabled, and the runtime database driver. Seed three authors in a transaction that commits before measurement. Two have posts and one does not, so the test catches a change from a left join to an inner join as well as extra statements.

```mermaid
flowchart LR
    A["Commit three-author fixture"] --> B["Reset Hibernate statistics"]
    B --> C["Read one page in a new transaction"]
    C --> D["Check titles and empty author"]
    D --> E["Check two prepared statements"]
```
1. `Commit three-author fixture` writes the authors and posts before the measured read. Fixture inserts and generated-ID work do not belong in the read budget.
2. `Reset Hibernate statistics` starts the count after fixture creation. These counters belong to the shared `SessionFactory`, so isolate the test from concurrent users of that factory.
3. `Read one page in a new transaction` calls the Spring-managed service. A new persistence context prevents the write setup from supplying already-managed entities to the read.
4. `Check titles and empty author` verifies exactly what the page is for, including the author with no matching child rows.
5. `Check two prepared statements` checks the observed cost for this nonempty page: one ID select and one fetch select. A lazy lookup per author would exceed the budget.

```java
package com.example.blog;

import static org.junit.jupiter.api.Assertions.assertEquals;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import java.util.List;
import org.hibernate.SessionFactory;
import org.hibernate.stat.Statistics;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.transaction.support.TransactionTemplate;

@SpringBootTest
class AuthorPageQueryTest {

    private final AuthorPageService service;
    private final EntityManager entityManager;
    private final EntityManagerFactory entityManagerFactory;
    private final TransactionTemplate transaction;

    @Autowired
    AuthorPageQueryTest(
            AuthorPageService service,
            EntityManager entityManager,
            EntityManagerFactory entityManagerFactory,
            TransactionTemplate transaction) {
        this.service = service;
        this.entityManager = entityManager;
        this.entityManagerFactory = entityManagerFactory;
        this.transaction = transaction;
    }

    @Test
    void firstPageKeepsEmptyAuthorsWithinStatementBudget() {
        transaction.executeWithoutResult(status -> {
            Author ana = new Author("Ana");
            Author ben = new Author("Ben");
            Author chi = new Author("Chi");

            entityManager.persist(ana);
            entityManager.persist(ben);
            entityManager.persist(chi);
            entityManager.persist(new Post("First draft", ana));
            entityManager.persist(new Post("Release notes", ben));
        });

        Statistics statistics = entityManagerFactory
                .unwrap(SessionFactory.class)
                .getStatistics();
        statistics.clear(); // Exclude fixture writes and ID allocation.

        assertEquals(
                List.of("Ana: [First draft]", "Ben: [Release notes]", "Chi: []"),
                service.summaries(0));
        assertEquals(2L, statistics.getPrepareStatementCount());
    }
}
```

`getPrepareStatementCount()` counts prepared statements reported by Hibernate; it is not a universal counter for database commands or rows. In this isolated read it distinguishes the two-select plan from a plan with secondary collection loads. Run the measurement against a clean fixture database without parallel tests touching the factory. Against the same fixture and without batch fetching, `PerAuthorQueryService.summaries()` prepares four statements, whereas `JoinedAuthorService.summaries()` prepares one.

Before shipping, try a fixture with more than ten authors, including one with enough posts to make the joined result visibly larger than the parent page. Check the exact page boundary, the statement count, and how many rows the database returns. Then look at request latency under concurrent reads. The failure you started with was a page that spent too long waiting while each individual statement looked fast; measuring only the slowest statement would miss it again.

**Key points**
- Commit fixtures before measuring, and use a fresh persistence context for the read.
- Assert the response and the statement budget together.
- Check the page boundary and child row volume with representative data.
