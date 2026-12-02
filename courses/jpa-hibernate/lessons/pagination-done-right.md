# Pagination Done Right

The admin list of published posts loads page one in 40 ms. A support engineer opens page 40 and waits three seconds. Nothing in the code looks different between the two pages: the controller passes the page number through, the repository returns a `Page`, the template renders rows. The only thing that changed is a number the user clicked.

The first fix the team tries is worse. They raise the page size to 200, fetch everything in one go, and slice it in the controller with `subList`. The database stops complaining, but the heap graph shows a 200-megabyte spike whenever an editor scrolls, and the garbage collector runs during the same request that needs to answer.

The second attempt switches the infinite-scroll feed to `Page<Post>`. Each full page normally needs two statements: one for the rows and another to count the published posts. Spring Data can infer the total on some short pages, but the feed never needs a total in the first place.

The change that actually fixes both problems is small. The team stops asking the database to find page 40 by walking past 39 pages of rows, and starts asking for rows that come after the last identifier the client already has. They also stop counting when the screen does not show a count.

Pagination is not a UI feature bolted onto a query. It is a contract about ordering, page size, and where the work happens. Get the order wrong and rows repeat. Get the offset deep and the scan cost grows with the page number.

**Pagination is the act of reading a large, totally ordered result set in bounded pages, with the selection and the ordering done by the database rather than by the JVM.**

## The Problem: Rows You Never Render

An `offset`-based page asks the database to produce rows in order, skip the first N, and return up to M. An ordered index scan can avoid a separate sort, but it still has to produce the skipped matching rows and may visit heap pages. With enough matches, page 40 at size 20 requires 800 rows from the child scan, of which `Limit` discards 780. At a fixed page size, increasing the offset increases that work.

Both paths below use the same filter and `ORDER BY id ASC`. Assume enough matching rows and an ordered B-tree scan.

```mermaid
flowchart TD
    A["Numbered request for page 40"] --> B["Send offset 780 and limit 20"]
    B --> C["Ordered scan produces 800 matching tuples"]
    C --> D["Limit discards the first 780"]
    D --> E["Return 20 rows"]
    F["Next-page request with cursor id 4500"] --> G["Start a B-tree range scan for id > 4500"]
    G --> H["Return the next 20 matching rows"]
```

1. `A` asks for human-numbered page 40. `B` applies `setFirstResult(780)` and `setMaxResults(20)`.
2. In `C`–`E`, `Limit` pulls 800 matching tuples from the ordered child scan, discards 780, and returns 20. The page size bounds the output, not the scan work.
3. `F` is a different request: the client already has `id = 4500` from its preceding batch. `G` starts at the strict range boundary; the cursor row itself need not still exist.
4. `H` returns the same 20 rows as the offset path if `4500` was the 780th matching ID and the result set has not changed. A page number alone does not supply that boundary.

Three properties make pagination correct, and all three are decisions you make in the query:

- The order must be **total**. Two posts created in the same millisecond have no defined relative order, so the database may place them differently in two runs, and a row can appear on two pages or on none. Add a unique tiebreaker, usually the id, to every sort.
- The size must be **bounded and enforced server-side**. A `size` parameter from the query string that reaches `PageRequest.of` without a cap lets a client ask for a million rows.
- The count must be **optional**. A count query is a second scan over the same predicate. It is worth it when the UI prints "page 3 of 176"; it is waste when the UI only asks "is there more".

A last point about what pagination buys. For an ordinary paged select, the database limit bounds the number of posts returned. It does not bound the size of each post, the number of children loaded for those posts, or the memory used by the rest of the request. It does not bound total latency if the sort has no supporting index, and it does not make a slow predicate fast. For `WHERE published = true ORDER BY created_at DESC, id DESC`, a B-tree on `(published, created_at DESC, id DESC)` can supply the order without a separate sort. Offset pagination still consumes the skipped rows; a matching keyset predicate can avoid that work.

**Key points**

- With enough matches, an ordered scan feeds `offset + pageSize` rows to `Limit`; deep offsets increase work even when the response size stays fixed.
- A total order with a unique tiebreaker is a correctness requirement, not a nicety.
- Counting is a separate, optional query, decided per screen.

## Writing Paginated Queries

The model is two posts-and-comments tables with an author. `Comment` exists to demonstrate the collection pitfall later.

```java
package com.example.pagination;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.HashSet;
import java.util.Set;

@Entity
@Table(name = "posts")
public class Post {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false)
    private String title;

    @Column(nullable = false)
    private boolean published;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "author_id", nullable = false)
    private Author author;

    @OneToMany(mappedBy = "post", fetch = FetchType.LAZY)
    private Set<Comment> comments = new HashSet<>();

    protected Post() {
    }

    public Post(String title, Author author, Instant createdAt) {
        this.title = title;
        this.author = author;
        this.createdAt = createdAt;
        this.published = true;
    }

    public Long getId() { return id; }
    public String getTitle() { return title; }
    public Instant getCreatedAt() { return createdAt; }
    public Author getAuthor() { return author; }
    public boolean isPublished() { return published; }
    public Set<Comment> getComments() { return comments; }
}

@Entity
@Table(name = "authors")
class Author {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false)
    private String name;

    protected Author() {
    }

    public Author(String name) {
        this.name = name;
    }

    public String getName() { return name; }
}

@Entity
@Table(name = "comments")
class Comment {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false)
    private String body;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "post_id", nullable = false)
    private Post post;

    protected Comment() {
    }

    public Long getId() { return id; }
}
```

The repository shows three result shapes for published posts. For a paged request, `Page` asks for up to the requested size and may run a count; `Slice` asks for one extra result and does not count. The annotated query fetches the required to-one author. Its explicit `countQuery` counts the same posts without the fetch join. Use an explicit count when automatic derivation would fail or count a different set.

```java
package com.example.pagination;

import java.util.List;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Slice;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

public interface PostRepository extends JpaRepository<Post, Long> {

    // Runs a count query only when Spring Data needs it to determine the total.
    Page<Post> findByPublishedTrue(Pageable pageable);

    // For a paged request, asks for up to size + 1 results; does not count.
    Slice<Post> findByPublishedTrueOrderByIdAsc(Pageable pageable);

    // Keyset: pass PageRequest.of(0, size) to cap the batch without adding a nonzero offset.
    List<Post> findByIdGreaterThanAndPublishedTrueOrderByIdAsc(long id, Pageable pageable);

    @Query(value = """
            select p from Post p join fetch p.author
            where p.published = true
            """,
            countQuery = """
            select count(p) from Post p where p.published = true
            """)
    Page<Post> findPageWithAuthor(Pageable pageable);
}
```

The service owns the sort, not the controller. A caller-supplied `Sort` can expose mapped properties that were not intended for public sorting, or request an expensive order that no index supports. The `Author` shown here has no `password` property, so that path would fail rather than sort.

```java
package com.example.pagination;

import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PostFeedService {

    private final PostRepository repository;

    public PostFeedService(PostRepository repository) {
        this.repository = repository;
    }

    @Transactional(readOnly = true)
    public Page<PostSummary> page(int pageNumber, int pageSize) {
        int size = Math.clamp(pageSize, 1, 100);
        Pageable pageable = PageRequest.of(pageNumber, size,
                Sort.by(Sort.Direction.DESC, "createdAt", "id"));
        return repository.findPageWithAuthor(pageable)
                .map(this::toSummary);
    }

    private PostSummary toSummary(Post post) {
        return new PostSummary(post.getId(), post.getTitle(),
                post.getAuthor().getName(), post.getCreatedAt());
    }
}
```

`PostSummary` is a record, so a page of DTOs costs no lazy proxies and no open transaction while the view renders.

```java
package com.example.pagination;

import java.time.Instant;

public record PostSummary(Long id, String title, String authorName, Instant createdAt) {
}
```

| Return type | Content and count queries for a paged request | Use when |
|---|---|---|
| `Page<T>` | Select up to the requested size; count if needed | The UI needs a total or page count |
| `Slice<T>` | Select up to size + 1; no count | The UI needs `hasNext()` and offset is acceptable |
| `List<T>` with a keyset predicate | Select up to the requested limit; no count | Sequential navigation by cursor |

The relationship between the types is fixed by the interfaces themselves.

```mermaid
classDiagram
    class Pageable {
        <<interface>>
        int getPageNumber()
        int getPageSize()
        long getOffset()
    }
    class AbstractPageRequest
    class PageRequest
    class Slice {
        <<interface>>
        boolean hasNext()
    }
    class Page {
        <<interface>>
        long getTotalElements()
        int getTotalPages()
    }
    class Sort
    Pageable <|.. AbstractPageRequest
    AbstractPageRequest <|-- PageRequest
    Slice <|-- Page
    PageRequest --> Sort
```

1. `Pageable` describes paging and sorting and can also represent an unpaged request.
2. `PageRequest` inherits the offset calculation from `AbstractPageRequest`. `PageRequest.of(2, 20)` describes the third page, at offset 40.
3. `PageRequest` carries a `Sort`. The overload without a sort is unsorted.
4. `Slice` exposes content and navigation, including `hasNext()`, without a total.
5. `Page` extends `Slice` and adds `getTotalElements()` and `getTotalPages()`. Spring Data runs a count only when it cannot infer the total.
6. A `Page` can be assigned to a `Slice` variable. That does not change the execution strategy selected from the repository method's declared return type.

**Key points**

- A paged `Page` requests up to the page size and may count; a paged `Slice` requests one extra result instead of counting.
- Give `@Query` an explicit `countQuery` when a fetch join would break count derivation.
- Cap the page size and choose the sort on the server, not in the request.

## Under the Hood

Two different moments matter: what Spring Data builds when the application starts, and what Hibernate and PostgreSQL do per call.

With the default eager repository bootstrap, Boot enables Spring Data JPA repository registration and a `JpaRepositoryFactoryBean` creates the `JpaRepositoryFactory`. The factory uses a `JpaQueryLookupStrategy` to resolve query methods, not inherited CRUD implementations, default methods, or custom fragment implementations. For a derived method such as `findByPublishedTrue`, `PartTreeJpaQuery` uses a `PartTree` to parse the `find…By` prefix and the `PublishedTrue` predicate. It keeps the parsed structure and prepares the select and count from it. The sort supplied by a `Pageable` is handled at invocation time; the executable select is not fixed at startup. The JPQL `@Query` shown here is handled by `SimpleJpaQuery`. With no explicit `countQuery`, Spring Data uses the selected query enhancer to derive the count from the declared query. The proxy's `QueryExecutorMethodInterceptor` uses the resolved repository queries. Spring Data can ask the JPA provider to validate a declared JPQL select and its page count query during initialization; it does not execute those queries to resolve the method. Other startup work, such as schema validation, can contact the database.

At invocation, the interceptor dispatches to the resolved JPA query. The query uses the strategy associated with the declared method: `PagedExecution` for `Page`, `SlicedExecution` for `Slice`, and `CollectionExecution` for the plain `List` shown here. Query preparation applies the `Pageable` bounds; `CollectionExecution` reads the resulting list without requesting a count.

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Repository
    participant S as Spring Data
    participant H as Hibernate
    participant P as PostgreSQL
    C->>R: findByPublishedTrue page 2 size 20 sort createdAt desc, id desc
    R->>S: PagedExecution.doExecute
    S->>H: getResultList offset 40
    H->>P: select rows offset 40 fetch next 20
    P-->>H: 20 rows
    H-->>S: List of 20 Post
    S->>H: count query getResultList
    H->>P: select count of posts
    P-->>H: 3500
    S-->>C: Page with content and total 3500
```

1. The client calls the repository proxy with a `PageRequest` whose offset is 40 and whose sort is `createdAt DESC, id DESC`.
2. The proxy's interceptor delegates to `PagedExecution.doExecute`, the implementation chosen for a `Page` return type.
3. Spring Data applies `setFirstResult(40)` and `setMaxResults(20)` to the JPA query before reading rows.
4. Hibernate renders the SQL. On PostgreSQL 19 it uses the standard form `offset ? rows fetch next ? rows only` rather than `limit`.
5. PostgreSQL plans the statement: an index scan on `(published, created_at DESC, id DESC)` can supply that order and feed a `Limit` node that discards the first 40 tuples.
6. Twenty rows travel back over JDBC, and Hibernate hydrates them into `Post` instances, registering each under its `EntityKey` in the persistence context so a repeated row in one result becomes one object.
7. `PagedExecution` then asks `PageableExecutionUtils.getPage` for the page object, and the total is supplied by a `LongSupplier` that has not run yet.
8. For a paged request, a short first page establishes the total as its content size. A short, nonempty later page establishes it as offset plus content size. A full page or an empty later page invokes the supplier. For an unpaged request, the total is the content size.
9. When the count does run, Hibernate executes the second statement, and the scalar is passed to `new PageImpl<>(content, pageable, total)`.
10. The client receives content plus 3500, and the template can print the page count.

For a paged request, `SlicedExecution` sets the maximum to `pageSize + 1`. If that extra result arrives, it trims the content and constructs a `SliceImpl` with `hasNext()` set to `true`. Use `Slice` for infinite scroll when the client only needs `hasNext()`; use `Page` if the client also needs a total.

Hibernate stores the JPA pagination bounds in the query options and can reuse a select plan from the `SessionFactory` cache. For the ordinary JPQL select shown here, the bounds become JDBC parameters in the SQL, so Hibernate does not read the skipped rows to implement the offset. A paged collection fetch join can take a different path, including in-memory pagination or the cached-plan failure described below.

### See It Yourself

Enable SQL and parameter logging in `src/main/resources/application.yml`. Compare a full `Page` with a paged `Slice`: the full page needs a count, while the slice does not. A short page may skip the count, and either request can issue additional SQL if it loads associations separately.

```yaml
spring:
  jpa:
    open-in-view: false
    properties:
      hibernate:
        default_batch_fetch_size: 32
        generate_statistics: true
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

`org.hibernate.orm.jdbc.bind` at `TRACE` prints the bound values, so you can see `40` and `20` in the parameter list. With `generate_statistics` enabled, `sessionFactory.getStatistics().getPrepareStatementCount()` reports a cumulative count for the `SessionFactory`. In an isolated test, take the before-and-after difference. Under concurrent traffic, use request-scoped SQL tracing to attribute statements to a request. For the offset cost, run the generated content SQL with `EXPLAIN (ANALYZE, BUFFERS)` at offsets 0 and 780. Compare how many rows the child produces with how many `Limit` emits, and compare buffer usage. A breakpoint on `JpaQueryExecution.PagedExecution.doExecute` shows the `JpaParametersParameterAccessor` holding the `Pageable` before any SQL is sent.

**Key points**

- With eager bootstrap, Spring Data resolves repository queries at initialization; each invocation supplies its own bounds and any dynamic sort.
- Of these three result shapes, only `Page` may need a separate count to determine a total.
- `PageableExecutionUtils` skips the count for a short first page or a short, nonempty later page.

## Production Concerns and Pitfalls

With an ordered scan, `Limit` still consumes the preceding matching rows even when the index supplies the order. At fixed size, a deeper offset increases the number of rows consumed, although elapsed time depends on the plan and data. For ascending ID order, keyset pagination replaces the offset with `WHERE id > :lastId`, allowing an appropriate index to start near the cursor. Check the actual plan rather than assuming an index scan.

```java
package com.example.pagination;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PostKeysetService {

    private final EntityManager em;

    public PostKeysetService(EntityManager em) {
        this.em = em;
    }

    @Transactional(readOnly = true)
    public List<PostSummary> nextPage(Long afterId, int size) {
        int pageSize = Math.clamp(size, 1, 100);
        String jpql = """
                select p from Post p
                join fetch p.author
                where p.published = true
                """
                + (afterId == null ? "" : " and p.id > :afterId")
                + " order by p.id asc";
        var query = em.createQuery(jpql, Post.class).setMaxResults(pageSize);
        if (afterId != null) {
            query.setParameter("afterId", afterId);
        }
        List<Post> posts = query.getResultList();
        return posts.stream()
                .map(p -> new PostSummary(p.getId(), p.getTitle(),
                        p.getAuthor().getName(), p.getCreatedAt()))
                .toList();
    }
}
```

A fetch join on a to-one association is safe with `setMaxResults`, because it does not multiply rows. A fetch join on a collection does.

```mermaid
stateDiagram-v2
    [*] --> FirstPage
    FirstPage --> ReturnRows: query without a cursor predicate
    ReturnRows --> Done: batch shorter than the effective page size
    ReturnRows --> AwaitNextRequest: full batch, retain last returned id
    AwaitNextRequest --> ReturnRows: next request queries id greater than cursor
    Done --> [*]
```

1. `FirstPage` filters on publication status but does not add an ID lower bound.
2. After either query, `ReturnRows` delivers the batch. A short batch, including an empty first batch, ends traversal.
3. After a full batch, the client can request another using the last returned ID. If that ID is `4500`, the next query uses `id > 4500`.
4. A full batch does not prove another row exists. Fetch one extra result if the response must report `hasNext` accurately, and build the cursor from the last row actually returned.
5. The cursor carries the position between requests; no transaction stays open across those requests.

The following collection fetch join is unsafe to page. Hibernate deduplicates the returned root entities, but SQL can still produce one row per parent-child match. Adding `distinct` does not make a limit on those joined rows a limit on complete posts.

```java
package com.example.pagination;

import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

// Wrong: paged query that fetches a collection.
public interface PostRepositoryWithComments extends JpaRepository<Post, Long> {

    @Query("select distinct p from Post p join fetch p.comments where p.published = true")
    Page<Post> findAllWithComments(Pageable pageable);
}
```

In Hibernate 7.4, a paged collection fetch join can return all matching posts if it reuses a cached plan from an unpaged execution of the same JPQL. The plan cache is associated with the `SessionFactory`, not an individual `Session`; the relevant condition is reuse of the plan. Page the parent IDs first, then load collections for the selected parents without paginating the collection fetch. Batch fetching is another way to initialize those collections in groups.

```java
package com.example.pagination;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PostPageLoader {

    private final EntityManager em;

    public PostPageLoader(EntityManager em) {
        this.em = em;
    }

    @Transactional(readOnly = true)
    public List<Post> pageWithComments(long afterId, int size) {
        List<Long> ids = em.createQuery("""
                        select p.id from Post p
                        where p.published = true and p.id > :afterId
                        order by p.id asc
                        """, Long.class)
                .setParameter("afterId", afterId)
                .setMaxResults(Math.clamp(size, 1, 100))
                .getResultList();
        if (ids.isEmpty()) {
            return List.of();
        }
        List<Post> posts = em.createQuery("""
                        select p from Post p join fetch p.author
                        where p.id in :ids and p.published = true
                        order by p.id asc
                        """, Post.class)
                .setParameter("ids", ids)
                .getResultList();
        posts.forEach(p -> p.getComments().size());
        return posts;
    }
}
```

The `getComments().size()` call is not decoration: it initialises the lazy collection inside the read-only transaction, so `open-in-view: false` does not turn the view layer into a `LazyInitializationException`. With `default_batch_fetch_size: 32`, Hibernate can initialize up to 32 eligible collections together. The statement count depends on what is already loaded and which collections are available to batch; the generated SQL need not use a literal `IN` list.

Two smaller traps. First, `@Transactional(readOnly = true)` is a hint to Spring's transaction infrastructure. With Hibernate, Spring can suppress automatic flushing and reduce dirty checking for entities loaded as read-only. Spring can also propagate the hint to JDBC when the transaction and connection setup supports it. PostgreSQL rejects an `UPDATE` to a persistent table if the update reaches a transaction that is actually read-only. Second, `Sort.by` records property names; Spring Data applies them when it builds the query. An invalid path can fail, while a valid but unintended path can expose relative values or trigger an expensive join or sort. Map public sort names to allowlisted orders before constructing the `PageRequest`.

**Key points**

- Offset cost grows with the page number; with a matching index, keyset lets the scan start at the cursor instead.
- Never page a collection fetch join; page parent ids, then fetch.
- Batch fetching and inside-transaction initialisation replace eager joins for collections.
- Cap page size and allowlist sort properties at the boundary.

## What Pagination Is NOT

### It is not `LIMIT` without a total order

Without `ORDER BY`, `LIMIT 20` returns whichever 20 rows the execution plan produces first. A different plan, parallel execution, or a table rewrite such as `VACUUM FULL` can change which rows those are. `ORDER BY created_at` still leaves tied timestamps unordered relative to one another. If a page boundary splits that group, separate executions can repeat or omit rows. Add a unique tiebreaker such as `id`; then choose an index that can support the order, for example `(created_at DESC, id DESC)`.

### It is not "load it all and slice in Java"

`findAll()` followed by `subList(offset, offset + size)` moves the work from the database to the JVM. Every result row is transferred and hydrated before Java selects the sublist. The working set grows with the result. A repository transaction can end when `findAll()` returns, but the loaded list still retains its entities; a `subList()` view can also retain the backing list. While the persistence context is active, loaded entities remain managed until they are detached or the context is cleared or closed. At a thousand rows it looks fine on a laptop; at a million it is an outage.

### It is not a count you always need

A `Page` provides totals such as “page 3 of 175” for 3,500 matches at size 20. When Spring Data cannot infer the total from the content, it runs a separate count over the matching predicate. A feed that needs only `hasNext()` can use `Slice`, or a keyset query that fetches one extra result. A caller that only needs the batch can use a bounded `List`.

**Key points**

- No total order means non-deterministic pages, not just an ugly sort.
- In-memory slicing moves unbounded work into the JVM and the persistence context.
- A count is a product decision; do not run it when nothing renders it.

## Putting It All Together

The decision is small enough to memorise: pick the page mechanism from what the screen does, then pick the sort key from the index you can afford.

```mermaid
flowchart TD
    S["List screen over a large table"] --> Q{"Does the UI need an exact total?"}
    Q -->|Yes| P["For numbered pages, use Page; supply countQuery when needed"]
    Q -->|No| L["For offset navigation with hasNext, use Slice"]
    P --> D{"Is navigation sequential and measured offset cost too high?"}
    L --> D
    D -->|Yes| K["Use keyset with a total order; fetch one extra for hasNext"]
    D -->|No| O["Keep offset paging with a capped size"]
    K --> T["If a total is required, count matches without the cursor predicate"]
    T --> I["Choose an index that supports the order and verify the plan"]
    O --> I
```

1. Decide separately whether the screen needs exact totals, arbitrary page jumps, and `hasNext()`.
2. For numbered navigation, use `Page` for totals and `Slice` for `hasNext()` without a total. Supply `countQuery` when automatic derivation does not count the right set.
3. For sequential navigation with costly offsets, use keyset pagination. With ascending ID order, use `WHERE id > :afterId ORDER BY id ASC`. If the screen needs `hasNext()`, fetch one extra and resume after the last row actually returned.
4. Keyset does not provide arbitrary numbered jumps. If its caller still needs an exact total, count the matching set without applying the cursor.
5. Verify the index with the real query plan. A B-tree can be scanned backward, and leading equality-constrained columns need not appear in `ORDER BY`.

Start by establishing a total order and enforcing a server-owned page-size limit. Choose the result shape based on what the caller needs, and supply an explicit count query where the derived one is unsuitable. Use keyset for sequential navigation when its trade-offs fit the API. Test tied sort keys, short and empty pages, and cursor continuation; use SQL logs and execution plans to verify count behavior and scan work.

**Key points**

- Choose `Page` for numbered results with totals, `Slice` for offset-based “load more,” and keyset for sequential navigation when offsets are too costly.
- Choose an index that can supply the requested order and confirm its use in the actual plan.
- Establish a total order and cap size; then choose the count and navigation strategies the caller needs.
