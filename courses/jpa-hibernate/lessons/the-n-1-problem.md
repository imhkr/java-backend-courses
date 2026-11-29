# The N+1 Problem

A page lists your blog's authors with the titles of their posts. On your laptop, with three authors, it appears instantly and the code is a loop you could explain to anyone.

In production there are two thousand authors. The same page takes seconds. Yet no single query looks slow in the database logs.

The problem is the count. The application ran one query to get the authors, then one more for each author to get that author's posts. Each is quick, and each still pays for a round trip to the database.

After the fix, the page needs one or two queries no matter how many authors exist. The loop on the Java side does not change.

**The N+1 problem is running one query for a list of N rows and then up to N more queries to load something related to each row.**

## Watching It Happen

Two entities are enough: an author has many posts. Both associations are lazy, which means Hibernate loads them only when you touch them.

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

    public Long getId() {
        return id;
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

The application class is the usual Spring Boot entry point.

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

The service builds one line of text per author.

```java
package com.example.blog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AuthorService {

    private final EntityManager entityManager;

    public AuthorService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<String> summaries() {
        List<Author> authors = entityManager
                .createQuery("select a from Author a order by a.id", Author.class)
                .getResultList();

        return authors.stream()
                .map(a -> a.getName() + ": "
                        + a.getPosts().stream().map(Post::getTitle).toList())
                .toList();
    }
}
```

With three authors, Hibernate runs four statements. Aliases and column order may differ slightly on your machine.

```text
select a1_0.id,a1_0.name from author a1_0 order by a1_0.id
select p1_0.author_id,p1_0.id,p1_0.title from post p1_0 where p1_0.author_id=?
select p1_0.author_id,p1_0.id,p1_0.title from post p1_0 where p1_0.author_id=?
select p1_0.author_id,p1_0.id,p1_0.title from post p1_0 where p1_0.author_id=?
```

The first statement is the "1". The three that follow are the "N", fired one at a time by `a.getPosts()`.

```mermaid
sequenceDiagram
    participant A as Application
    participant D as Database
    A->>D: select all authors
    D-->>A: N authors
    loop once per author
        A->>D: select posts where author_id = ?
        D-->>A: posts of one author
    end
```

The diagram shows why the cost grows with your data: the number of trips is tied to the number of rows returned by the first query.

### Eager loading does not save you

`@ManyToOne` is eager by default in Jakarta Persistence. If you remove `fetch = FetchType.LAZY` from `Post.author` and run `select p from Post p`, Hibernate must load every author, and a JPQL query does not turn that mapping into a join for you. It issues extra selects for the distinct authors, even if your code never reads them.

Eager mappings move the N+1 somewhere harder to see. Keep associations lazy and decide per query what to load.

## Detecting It

You cannot fix what you do not count. Start by logging SQL in development, and turn on Hibernate's statistics.

```yaml
spring:
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: create-drop   # test database only
    properties:
      hibernate:
        generate_statistics: true
logging:
  level:
    org.hibernate.SQL: debug
    org.hibernate.orm.jdbc.bind: trace   # shows parameter values
```

The signature is easy to recognise: the same `select` repeated many times with different parameters. Statistics have a cost, and parameter logging can expose personal data, so keep both out of production by default.

Logs rely on someone looking. A test keeps looking after you have moved on.

```java
package com.example.blog;

import static org.assertj.core.api.Assertions.assertThat;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import org.hibernate.SessionFactory;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.transaction.support.TransactionTemplate;

@SpringBootTest
class AuthorQueryCountTest {

    @Autowired AuthorService service;
    @Autowired EntityManager entityManager;
    @Autowired EntityManagerFactory entityManagerFactory;
    @Autowired TransactionTemplate transaction;

    @Test
    void summariesUseOneStatement() {
        transaction.executeWithoutResult(status -> {
            for (String name : new String[] {"Ana", "Ben", "Chi"}) {
                var author = new Author(name);
                entityManager.persist(author);
                entityManager.persist(new Post("Hello from " + name, author));
            }
        });
        var statistics = entityManagerFactory
                .unwrap(SessionFactory.class)
                .getStatistics();
        statistics.clear();

        service.summaries();

        assertThat(statistics.getPrepareStatementCount()).isEqualTo(1);
    }
}
```

Against the service above, this test fails because the count is 4. Seed at least two or three parents: with a single author, N+1 is only 2 queries and easy to mistake for normal. The project needs `spring-boot-starter-data-jpa` and a database such as H2 (`com.h2database:h2`, runtime scope), and the test needs `spring-boot-starter-data-jpa-test` in test scope.

## Fixing It

Every fix does one of two things: load the related data in the same query, or load it for many parents at once.

### Fetch join

Tell the query to load the posts along with the authors. In `AuthorService`, change the JPQL.

```java
List<Author> authors = entityManager
        .createQuery("""
                select a from Author a
                left join fetch a.posts
                order by a.id
                """, Author.class)
        .getResultList();
```

```text
select a1_0.id,a1_0.name,p1_0.author_id,p1_0.id,p1_0.title
from author a1_0
left join post p1_0 on a1_0.id=p1_0.author_id
order by a1_0.id
```

One statement. Use `left join fetch`, because a plain `join fetch` is an inner join and drops authors who have no posts. The SQL returns one row per post, but Hibernate removes the duplicate authors from the result, so you do not need `distinct`.

The trade-off is row width: author columns are repeated on every post row. Fetching two collections side by side is worse, since the database returns every combination of them. With two `List` collections, Hibernate refuses and throws `MultipleBagFetchException`. Switching to `Set` silences the error but keeps the multiplied rows.

### Entity graph

An entity graph states what to load separately from the query text. With Spring Data JPA it is one annotation.

```java
package com.example.blog;

import java.util.List;
import org.springframework.data.jpa.repository.EntityGraph;
import org.springframework.data.jpa.repository.JpaRepository;

public interface AuthorRepository extends JpaRepository<Author, Long> {

    @EntityGraph(attributePaths = "posts")
    List<Author> findByNameStartingWith(String prefix);
}
```

The SQL is a left join, much like the fetch join. The benefit is reuse: the same query can be run with or without the graph. The costs of joining a collection are the same, and a reader has to look at the annotation to know what gets loaded. The next lesson compares the two in detail.

### Batch fetching

Instead of joining, let Hibernate load the posts of many authors in one go when the first collection is touched.

```java
@OneToMany(mappedBy = "author")
@BatchSize(size = 50)   // org.hibernate.annotations.BatchSize
private List<Post> posts = new ArrayList<>();
```

Or set a default for the whole application.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        default_batch_fetch_size: 50
```

The second query now covers a group of parents. Its shape depends on the database: an `in (...)` list on H2, for example, or an array parameter on PostgreSQL. This is the PostgreSQL form.

```text
select a1_0.id,a1_0.name from author a1_0 order by a1_0.id
select p1_0.author_id,p1_0.id,p1_0.title from post p1_0 where p1_0.author_id = any (?)
```

With 120 authors and a batch size of 50, that is 1 query for authors and 3 for posts. It is still more than one, but it no longer grows one-for-one. Batch fetching works well when you have several collections, and your code does not change. For a lazy `@ManyToOne`, put `@BatchSize` on the target entity class.

A related option, `@Fetch(FetchMode.SUBSELECT)`, loads all the collections in one second query by repeating the first query as a subquery.

### DTO projection

If the screen only needs a few values, do not load entities at all. Ask for exactly those values.

```java
package com.example.blog;

public record AuthorPostCount(String name, long postCount) {}
```

```java
List<AuthorPostCount> counts = entityManager
        .createQuery("""
                select new com.example.blog.AuthorPostCount(a.name, count(p.id))
                from Author a
                left join a.posts p
                group by a.id, a.name
                order by a.id
                """, AuthorPostCount.class)
        .getResultList();
```

There is nothing lazy left to trigger, and only the needed columns travel. The records are not managed, so changing data means loading entities separately, and each screen may need its own query.

## The Pagination Pitfall

Add paging to the fetch join and something subtle comes in. The database counts rows, but you want to count authors. A join produces several rows per author.

```java
List<Author> page = entityManager
        .createQuery("select a from Author a left join fetch a.posts order by a.id",
                Author.class)
        .setFirstResult(0)
        .setMaxResults(10)
        .getResultList();
```

What happens depends on your Hibernate version.

Before 7.4, including 6.x and earlier 7.x, Hibernate did not put the limit in the SQL. It read every matching row, built all the objects, and cut the list to 10 in the JVM. It logged warning `HHH90003004` saying the limit was applied in memory. The result was correct and the memory use grew with the table.

Hibernate 7.4 applies the limit inside the SQL on databases that support limits in subqueries, which is all supported ones except Sybase ASE. The limit counts authors, and only their posts are joined. The query hint `org.hibernate.limitInMemory` restores the old behaviour.

Do not rely on this yet. In tests with 7.4.15 and 7.4.17 on H2, the fetch join paged correctly the first time. After the same JPQL string had run once without a limit, a later paged call reused the unlimited SQL and returned every author, ignoring both `setFirstResult` and `setMaxResults`. There was no error and no warning. If you depend on a fetch join with paging, write a test that runs the query unpaged first and then paged, and check the result size after every upgrade.

If you maintain an older version, make the problem fail loudly instead of relying on someone reading warnings.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          fail_on_pagination_over_collection_fetch: true
```

The dependable approach on any version is two steps: page over ids first, then fetch those authors with their posts.

```java
List<Long> ids = entityManager
        .createQuery("select a.id from Author a order by a.id", Long.class)
        .setFirstResult(0)
        .setMaxResults(10)
        .getResultList();

List<Author> page = entityManager
        .createQuery("""
                select a from Author a
                left join fetch a.posts
                where a.id in :ids
                order by a.id
                """, Author.class)
        .setParameter("ids", ids)
        .getResultList();
```

Neither query combines a limit with a collection fetch, so both behave the same however often they run. Batch fetching is the other clean answer: page over plain authors, and let the posts load in batches.

## What the N+1 Problem Is NOT

### It is not solved by making everything eager

Eager mappings load data whether or not you need it, and queries can still issue the extra selects. You also lose the ability to switch loading off for a particular query.

### It is not caused by lazy loading alone

Lazy loading is the trigger in the main example, but the eager `@ManyToOne` case shows the same pattern. The cause is a query plan that does not match what the code goes on to use.

### It is not an argument for one giant query

Joining every association multiplies rows. Two or three focused queries are often cheaper than one that returns a huge combined result.

### It is not something a cache fixes

A cache can hide repeated lookups once it is warm. A cold cache still runs every query, and you now have invalidation to think about. Fix the fetching first.

## Putting It All Together

Start from what the use case reads, then pick the fix.

```mermaid
flowchart TD
    A["Need related data"] --> B{"Will you modify entities?"}
    B -- "No" --> C["DTO projection"]
    B -- "Yes" --> D{"One collection?"}
    D -- "Yes" --> E["Fetch join or entity graph"]
    D -- "No, several" --> F["Batch fetching"]
```

The flowchart is a starting point, not a law. A to-one association is cheap to join, even several of them. Collections are where you need to think.

A reasonable team routine is to set `default_batch_fetch_size` as a safety net, add explicit fetching to the queries that matter, and write a statement-count test for each important endpoint. Then try it with realistic data volumes and read the SQL, because a count of one says nothing about how many rows that one query returns.
