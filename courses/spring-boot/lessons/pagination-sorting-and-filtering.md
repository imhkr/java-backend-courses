# Pagination, Sorting, and Filtering

At first, `GET /products` returns the entire catalog. There are 40 products, so the browser downloads them all and sorts them by price. A customer who asks to see only books still downloads every product.

Six months later, the catalog has 80,000 products. A customer wants the 25 cheapest active books. The browser could still do the work, but every refresh would make the server read, turn into JSON, and send thousands of rows the customer will never see.

You change the endpoint to accept `category=books&active=true&sort=price,asc&page=0&size=25`. The database keeps only the matching rows, puts them in order, and returns the first 25. If ten books have the same price, their IDs determine which comes first.

The screen now has a clear contract: send the same filters and sort with `page=1` to ask for the next group. It can also display how many products match, without receiving every matching product.

**Filtering selects which rows qualify, sorting puts those rows in a defined order, and pagination returns one bounded group from that ordered result.**

## Define the List Contract

Start with what a caller needs to express. A *filter* is a condition a row must satisfy. In this catalog, `category=books` means an exact match against a stored category code, and `active=true` means inactive products do not qualify. Omit either parameter and that condition is not applied. A caller can send `active=false` to ask specifically for inactive products. MVC also accepts `on`, `yes`, and `1` as true and `off`, `no`, and `0` as false, ignoring case for the words. An empty or whitespace-only `active` value is treated as no active filter.

A *sort* names a field and a direction. Here, `price,asc` means lowest price first, and `price,desc` means highest price first. The endpoint also accepts `id,asc` and `id,desc`. It does not accept every Java property or an arbitrary database expression. That makes the public contract smaller than the persistence model and lets you decide which sorts are worth supporting.

A *page* is a numbered group of results. **Page numbers start at zero:** `page=0` requests the first group, `page=1` the second. With `size=25`, `page=1` skips the first 25 matching, ordered rows. The number skipped is the *offset*: `page × size`. The *limit* is the maximum number of rows returned for that request.

```mermaid
flowchart LR
    A["Catalog rows"] --> B["Matching books"]
    B --> C["Price then ID order"]
    C --> D["Skip earlier rows"]
    D --> E["Return up to 25"]
```

1. **Catalog rows** are the possible results, including products the caller does not want.
2. **Matching books** are the rows left after applying `category=books` and `active=true`. Filtering first defines what the page and its total refer to.
3. **Price then ID order** places that matching set in a deterministic order. For this request, cheaper books come first, and equal prices are ordered by ascending ID.
4. **Skip earlier rows** moves past `page × size` rows in that order. Page zero skips none; page one skips 25.
5. **Return up to 25** takes at most one group's worth of rows. The last group can contain fewer, and a request past the end returns no items.

This is the logical order of operations, not an instruction to the database to build a full intermediate list at each step. A database index, a structure that helps PostgreSQL find rows in a useful order, can let it satisfy the filter and ordering together.

Spring Data gives you three types for the contract. `Sort` describes one or more property orders; it does not sort a Java collection when you construct it. `PageRequest` implements `Pageable`, the interface that describes which group to fetch and how to order it. `Page<T>` is the result: it contains the items for that group and supplies metadata such as the current page number, page size, total matching elements, and total pages. The request describes the work; the result describes what came back.

For this endpoint, the defaults are page `0`, size `25`, and sort `price,asc`. The maximum size is `100`. Reject out-of-range page and size values and unsupported sort strings. An omitted or empty `page`, `size`, or `sort` parameter uses its declared default. If a caller asks for a valid page beyond the end, return `200 OK` with an empty item list. That is a successful list query, not a missing product.

**Key points**
- `PageRequest` describes what to fetch, `Sort` describes the order, and `Page` describes the result.
- Page zero is the first page; `page=2&size=25` skips 50 matching, ordered rows.
- A unique final sort field makes the order deterministic for an unchanged result set.

## Build the Catalog Endpoint

Use `spring-boot-starter-webmvc` and `spring-boot-starter-data-jpa`, with the PostgreSQL JDBC driver at runtime. Put the following Java types under `com.example.catalog`, one public type per file, within the application's component and entity scan. The `products` table should have a `bigint` primary key named `id`, non-null `name` and `category` columns, a non-null `numeric(12,2)` `price` column, and a non-null `boolean` `active` column. This read example assumes the table already exists.

```mermaid
flowchart LR
    A["HTTP query parameters"] --> B["ProductController"]
    B --> C["ProductRepository"]
    C --> D["Page of products"]
    D --> E["CatalogPage response"]
```

1. **HTTP query parameters** carry the caller's filters, page number, page size, and sort.
2. **ProductController** checks the public input and creates a `PageRequest` from the accepted values. This is where public sort names turn into Java property names.
3. **ProductRepository** receives the filter values and page request. It retrieves only the requested range and supplies the total for the same filters.
4. **Page of products** contains the `Product` entities and pagination metadata. An entity is a Java object mapped to a database row.
5. **CatalogPage response** copies the public fields and metadata into a response type. The endpoint controls its JSON field names instead of exposing the entity or the framework's page implementation.

### Describe the Query

A repository is an interface through which application code reads or writes stored objects. This repository uses JPQL, a query language that names entities and their properties rather than tables and columns. `product.category` is a Java property; Hibernate knows which SQL column represents it.

```java
package com.example.catalog;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.math.BigDecimal;

@Entity
@Table(name = "products")
public class Product {
    @Id
    private Long id;

    @Column(nullable = false)
    private String name;

    @Column(nullable = false)
    private String category;

    @Column(nullable = false, precision = 12, scale = 2)
    private BigDecimal price;

    @Column(nullable = false)
    private boolean active;

    protected Product() {}

    public Long getId() {
        return id;
    }

    public String getName() {
        return name;
    }

    public BigDecimal getPrice() {
        return price;
    }
}
```

JPQL parameters such as `:category` carry values separately from the query text. The guards let the method accept `null` when the caller omits a filter. The *count query* asks how many rows match, without asking for any products. Its conditions must stay in step with the content query.

```java
package com.example.catalog;

import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface ProductRepository extends JpaRepository<Product, Long> {
    @Query(
        value = """
            select product from Product product
            where (:category is null or product.category = :category)
              and (:active is null or product.active = :active)
            """,
        countQuery = """
            select count(product) from Product product
            where (:category is null or product.category = :category)
              and (:active is null or product.active = :active)
            """
    )
    Page<Product> findCatalog(
            @Param("category") String category,
            @Param("active") Boolean active,
            Pageable pageable);
}
```

The optional guards keep this example to one method. For a busy endpoint, check the database plan with representative values, including omitted filters. If the guards give PostgreSQL a poor plan for common requests, consider separate query shapes that include only the conditions actually present. Keep the meaning of the filters the same whichever shape you choose.

### Validate Input and Shape the Response

The controller binds explicit HTTP parameters so it owns the names, defaults, and limits. The switch is an *allowlist*: only named public values are accepted. In particular, `Sort` takes entity properties, not raw SQL fragments. There is no reason to pass an unreviewed client string into it.

```java
package com.example.catalog;

import java.math.BigDecimal;
import java.util.List;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class ProductController {
    private final ProductRepository products;

    public ProductController(ProductRepository products) {
        this.products = products;
    }

    @GetMapping("/products")
    public CatalogPage list(
            @RequestParam(name = "category", required = false) String category,
            @RequestParam(name = "active", required = false) Boolean active,
            @RequestParam(name = "page", defaultValue = "0") int page,
            @RequestParam(name = "size", defaultValue = "25") int size,
            @RequestParam(name = "sort", defaultValue = "price,asc") String sort) {
        if (page < 0 || size < 1 || size > 100) {
            throw badRequest("Use page >= 0 and a size between 1 and 100");
        }
        if ((long) page * size > Integer.MAX_VALUE) {
            throw badRequest("Page offset is too large");
        }
        if (category != null && !category.matches("[a-z][a-z0-9-]{0,39}")) {
            throw badRequest("Use a lowercase category code");
        }

        Sort order = switch (sort) {
            // ID breaks ties so equal prices always have a defined order.
            case "price,asc" -> Sort.by(Sort.Order.asc("price"), Sort.Order.asc("id"));
            case "price,desc" -> Sort.by(Sort.Order.desc("price"), Sort.Order.asc("id"));
            case "id,asc" -> Sort.by(Sort.Order.asc("id"));
            case "id,desc" -> Sort.by(Sort.Order.desc("id"));
            default -> throw badRequest("Sort by price or id, using asc or desc");
        };

        Page<ProductItem> result = products
                .findCatalog(category, active, PageRequest.of(page, size, order))
                .map(product -> new ProductItem(
                        product.getId(), product.getName(), product.getPrice()));

        return new CatalogPage(result.getContent(), result.getNumber(), result.getSize(),
                result.getTotalElements(), result.getTotalPages());
    }

    private static ResponseStatusException badRequest(String message) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, message);
    }

    public record ProductItem(Long id, String name, BigDecimal price) {}

    public record CatalogPage(
            List<ProductItem> items, int page, int size, long totalElements, int totalPages) {}
}
```

The multiplication uses `long` so it cannot wrap at the `int` boundary before the check. The reason for that boundary is that JPA accepts an `int` first-result offset. This check protects the call from an unrepresentable offset; it is not a promise that a representable offset will be cheap.

`Page.map` converts just the items already on the page and retains the metadata. `size` is the requested capacity, not the number of items actually returned. For example, 26 matches at size 25 give page zero 25 items and page one one item. Both report a size of 25 and two total pages. An empty first page reports zero matching items and zero total pages.

**Key points**
- Apply optional filters in the repository query, not to the page after it comes back.
- Accept only public sort values you can support, and add a unique tie-breaker.
- Keep the content and count predicates equivalent, and publish your own response shape.

## Under the Hood

The code that starts the database work is `products.findCatalog(category, active, PageRequest.of(page, size, order))`. There are two different kinds of work to trace: building the repository machinery at startup and executing a particular request once the server is running.

### What Startup Builds

In a normal Boot application with eager initialization, Spring Data JPA uses `JpaRepositoryFactory` to build a repository proxy. A *proxy* is an object that implements the repository interface and routes method calls to their implementations. There is no hand-written `ProductRepository` implementation in this example.

`JpaQueryLookupStrategy` resolves `findCatalog` to the query declared with `@Query`. Spring Data can validate the JPQL when it prepares the repository; validation does not fetch catalog rows. The actual category, sort, offset, and limit are still unknown. They arrive with each HTTP request.

### What a Request Runs

```mermaid
sequenceDiagram
    participant M as MVC
    participant C as Controller
    participant R as Repository
    participant H as Hibernate
    participant P as PostgreSQL
    M->>C: Bind values and call list
    C->>R: Pass filters and PageRequest
    R->>H: Set order and row bounds
    H->>P: Run content SQL
    P-->>H: Return matching rows
    H-->>R: Return product list
    opt Count needed
        R->>H: Request matching count
        H->>P: Run count SQL
        P-->>H: Return count row
        H-->>R: Return count result
    end
    R-->>C: Return Page
    C-->>M: Return CatalogPage
```

1. **MVC → Controller:** `DispatcherServlet` dispatches to the mapped controller method through `RequestMappingHandlerAdapter`. MVC resolves `@RequestParam` arguments and converts strings such as `25` and `true`. A conversion failure can produce a bad request before `list` runs; the checks inside `list` handle values that converted but violate this endpoint's rules.
2. **Controller → Repository:** `list` checks the inputs, builds a `Sort` containing ordered `Sort.Order` values, and calls `PageRequest.of`. That request object carries the page number, page size, and sort. Creating it neither opens a connection nor sorts rows. On this call, `QueryExecutorMethodInterceptor` routes to the repository query prepared for `findCatalog`.
3. **Repository → Hibernate:** Spring Data JPA uses the `Sort` to add an `order by` to the declared content query. `JpaQueryExecution.PagedExecution` drives the page operation. The content query uses the JPA `Query` methods `setFirstResult` for a nonzero offset and `setMaxResults` for the limit. These are query settings, not instructions to skip items in a Java list after retrieval.
4. **Hibernate → PostgreSQL:** Hibernate translates the JPQL through its PostgreSQL dialect, the part that knows how to express queries for PostgreSQL, and submits SQL via JDBC. The category and active flag are bound values. PostgreSQL chooses an execution plan for the predicates, ordering, and row bounds.
5. **PostgreSQL → Hibernate:** PostgreSQL returns the rows in the requested range. It can have examined more rows than it returns: the offset can consume earlier matches, and a plan that cannot get rows in the requested order directly may need a sort.
6. **Hibernate → Repository:** Hibernate reads the JDBC result set, the driver's representation of returned rows, and materializes `Product` entities into a Java list. In this example there is one entity per returned row and no collection join that could multiply rows.
7. **Repository → Hibernate, if a count is needed:** Spring Data Commons' `PageableExecutionUtils.getPage` can infer a total from some content results. A short first page reveals the total; a later short, nonempty page reveals it as offset plus item count. A full page usually cannot reveal whether there are more rows, and an empty page beyond page zero does not reveal the total either. When Spring Data cannot infer it, it asks Hibernate to execute the declared count query.
8. **Hibernate → PostgreSQL:** The count query uses the same filter values but does not use the content query's sort, offset, or limit. It counts the full matching set, not the rows included in this page.
9. **PostgreSQL → Hibernate:** PostgreSQL returns one aggregate row with the count. The result is small, but finding the count can still require scanning many rows or index entries.
10. **Hibernate → Repository:** Hibernate hands the count result back to Spring Data. If the count branch was skipped, Spring Data already has a total inferred from the content list and page bounds.
11. **Repository → Controller:** Spring Data returns a `Page`, normally represented by `PageImpl`, combining the content list, the `Pageable` metadata, and a total. There is no list of every matching product on the application side.
12. **Controller → MVC:** The controller maps the page content to `ProductItem` records and returns a `CatalogPage`. MVC uses its JSON message converter, backed by Jackson, to write that response object to the HTTP body.

This endpoint uses synchronous MVC and blocking JDBC. The controller and repository call run on the servlet request thread; while JDBC waits for a result, the request thread does not continue executing controller code. PostgreSQL runs the SQL in its own server process. Spring Data does not automatically dispatch the count to a second application thread. An expensive content query followed by an expensive count makes one request wait for both.

### See It Yourself

Enable these loggers in a local `application.yml`. The binding logger can expose values from other queries too, so do not turn it on indiscriminately in a shared environment.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Send the following request against a catalog with at least 25 matching books. Look for the content statement's predicates, `order by`, and row limit. Because this is page zero, Hibernate need not emit an offset clause. A full page also lets you observe the count path.

```bash
curl -i 'http://localhost:8080/products?category=books&active=true&page=0&size=25&sort=price,asc'
```

Now request a first page whose filters match zero rows. Look for the content statement but no count for that call: an empty first page already tells Spring Data the total is zero. To follow that decision in a debugger, stop in `PageableExecutionUtils.getPage` and compare the content list size with the requested page size.

**Key points**
- Startup prepares the repository query; runtime supplies the filter values, order, offset, and limit.
- Hibernate sends the content query to PostgreSQL with row bounds; it does not page an already loaded list here.
- A `Page` supplies a total, but a separate count statement is only needed when Spring Data cannot infer it.

## Keep the Endpoint Predictable Under Load

A limit of 100 protects the response size. It does not cap the work needed to locate those 100 rows or count the whole matching set. A request for `page=4000&size=25` can make PostgreSQL step past 100,000 matches before it returns a single product. Slow queries hold database connections longer, leaving fewer connections available to other requests.

```mermaid
flowchart TD
    A["Catalog request"] --> B{"Deep offset?"}
    B -->|Yes| C["Cap depth or use a cursor"]
    B -->|No| D{"Need exact total?"}
    C -->|Keep numbered pages with a cap| D
    C -->|Switch to a cursor| G{"Need exact total with the cursor?"}
    G -->|Yes| H["Measure and supply a separate count"]
    G -->|No| I["Return items and next-cursor information"]
    D -->|Yes| E["Keep Page and measure count"]
    D -->|No| F["Use Slice for next-page checks"]
```

1. **Catalog request** asks for a bounded list. Decide what navigation the client actually needs before choosing how to fetch it.
2. **Deep offset?** asks whether the database must step over enough earlier matches to make the query too costly. Judge that from plans and measurements, not from response size.
3. On **Yes**, **Cap depth or use a cursor**. A depth cap rejects navigation beyond a documented limit. A *cursor* is a marker for the last sort key seen; it lets a subsequent query seek past that key instead of skipping a numbered group.
4. If you keep numbered pages, with or without a depth cap, **Need exact total?** asks whether callers need a count of all matching rows. If you switch to a cursor, ask the same question separately: supply and measure a separate count if required, or return items and next-cursor information without a total.
5. On **Yes**, **Keep Page and measure count**. The count is part of the contract, so inspect its cost separately from the content query.
6. On **No**, **Use Slice for next-page checks**. A `Slice<T>` is a bounded group that reports whether another group exists without supplying a total. Spring Data JPA can request one extra row to answer that question. A slice at a deep offset still has a deep offset; it removes count work, not skip work.

### Inspect the Work, Not Just the Response

Consider the `category=books`, `active=true`, `price,asc` path. This candidate index starts with the equality filter fields and continues with the two sort fields, so PostgreSQL can potentially read qualifying entries in the requested order. It is not a blanket recommendation for every combination of filters and directions. An index uses storage and must be maintained on writes.

```sql
CREATE INDEX products_category_active_price_id_idx
    ON products (category, active, price, id);

-- Compare these at shallow and deep offsets on representative data.
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, name, price
FROM products
WHERE category = 'books' AND active = true
ORDER BY price ASC, id ASC
LIMIT 25 OFFSET 100000;

EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*)
FROM products
WHERE category = 'books' AND active = true;
```

`EXPLAIN (ANALYZE, BUFFERS)` actually runs the statement. Use a suitable test database first. The SQL here isolates the two costs; also inspect the actual Hibernate statements because the guarded predicates in the application may produce different plans. Compare actual rows and buffer activity, not just whether an index name appears. Then pick an offset ceiling from the work you are willing to support, or change how the caller navigates.

Be especially careful not to convert this query into a collection fetch join while keeping the same page contract. A fetch join loads a relationship in the same query; a one-to-many collection can produce several SQL rows for one product. With Hibernate ORM 7.4, paging such a JPQL query can silently return all rows if the same JPQL previously ran unpaged. If the product list needs collection data, page product IDs first and fetch associations for those IDs, restoring the original page order, or consider batch fetching, which loads several collections together in separate queries.

**Key points**
- Bound page size and decide separately how deep callers are allowed to navigate.
- Measure content and count independently; a small response does not imply a cheap query.
- Use `Slice` when next-page information is enough, and avoid collection fetch joins in paged queries.

## What Pagination Is NOT

```mermaid
flowchart LR
    A["List endpoint"] --> B["Not an in-memory trim"]
    A --> C["Not a stable snapshot"]
    A --> D["Not an access check"]
```

1. **List endpoint** exposes a bounded list contract; it does not automatically supply every other property a caller might expect from that list.
2. **Not an in-memory trim** means the database should apply the predicates and row bounds before sending rows, rather than making Java discard most of a large result.
3. **Not a stable snapshot** means separate page requests can see different database states, even when they use the same deterministic order.
4. **Not an access check** means a filter provided by the caller cannot establish which rows the caller is entitled to read.

### Not an In-Memory Trim

This implementation can appear to work with a small catalog. It uses a repository method that returns every product, sorts the list in the database, then skips and limits in Java.

```java
package com.example.catalog;

import java.util.List;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;

public final class CatalogPagingExamples {
    private final ProductRepository products;

    public CatalogPagingExamples(ProductRepository products) {
        this.products = products;
    }

    public List<Product> loadEverythingThenTrim(int page, int size) {
        Sort order = Sort.by(Sort.Order.asc("price"), Sort.Order.asc("id"));
        return products.findAll(order).stream() // Wrong: fetches every product first.
                .skip((long) page * size)
                .limit(size)
                .toList();
    }

    public Page<Product> fetchOneGroup(int page, int size) {
        Sort order = Sort.by(Sort.Order.asc("price"), Sort.Order.asc("id"));
        // Right: pass the row bounds into the query before it runs.
        return products.findCatalog(null, null, PageRequest.of(page, size, order));
    }
}
```

With a large table, the first method makes the driver transfer and Hibernate create objects for all the returned products, even if the client sees only 25. Filtering a page in Java has a different bug: if you fetch 25 products and then remove non-books, the page can have empty slots even though more books are available, and the total still describes the unfiltered set. Put the filter and bounds in the same database query.

### Not a Stable Snapshot

A *snapshot* is the view of the database a statement or transaction reads. With PostgreSQL's default `READ COMMITTED` isolation, successive statements can see different committed data. When both content and count run, a concurrent change between those statements can affect the count. A later HTTP request for another page can also see inserts, deletes, or price changes that move rows across the page boundary.

Suppose a customer reads the 25 cheapest books, then someone inserts a cheaper book before the customer asks for page one. The old 25th book has shifted to position 26. The second request skips 25 rows and can show that book again. Ordering by `price, id` solves ambiguity among equal prices, not changes to the result set. A cursor over those two keys avoids shifting the boundary just because a row was inserted earlier, but it does not freeze the catalog or prevent every effect of price changes.

### Not an Access Check

An *access check* decides which rows the authenticated caller may see. If you later make the catalog store private products, `category=books` and `active=true` are preferences, not proof that the caller may see every matching book. A caller can change or omit either parameter.

Apply any required ownership or visibility condition from trusted server-side information, in both the content and count queries. A response that hides private items but includes them in `totalElements` can still reveal that private rows exist.

**Key points**
- Do not fetch all rows and trim in Java, or filter after the database has already paged.
- A tie-breaker gives deterministic ordering, not a shared snapshot across HTTP requests.
- Apply access constraints to the items and their totals, independently of client filters.

## Putting It All Together

The catalog now does less work in the application and gives clients a precise way to navigate. The caller selects a group, not a maximum number of products to download and sort itself. The database applies the same conditions when selecting items and when counting matches, and the response describes what that group represents.

```mermaid
flowchart LR
    A["First request"] --> B["Page zero"]
    B --> C["Keep filters, order, and page size"]
    C --> D["Request page one"]
    D --> E["Next group or empty list"]
```

1. **First request** specifies `category=books`, `active=true`, `sort=price,asc`, and `size=25`. It can omit `page` because the default is zero.
2. **Page zero** returns up to 25 matching books, plus the current page number, requested size, and totals.
3. **Keep filters, order, and page size** so page one continues where page zero left off. If the caller changes any of them, start again at page zero.
4. **Request page one** submits only the page-number change. With a size of 25, the database skips the first 25 matches.
5. **Next group or empty list** gives the caller more products if any remain. If a page no longer exists when requested, the same response shape holds and `items` is empty.

Try the contract against a catalog you control. A useful sample has 26 active books, at least two with the same price, an inactive book, and a product in another category. Keep the data unchanged between requests so you can isolate paging behavior from changes to the catalog.

```bash
curl -i 'http://localhost:8080/products?category=books&active=true&sort=price,asc&size=25'
curl -i 'http://localhost:8080/products?category=books&active=true&sort=price,asc&size=25&page=1'
curl -i 'http://localhost:8080/products?category=books&active=true&sort=price,asc&size=25&page=2'
curl -i 'http://localhost:8080/products?size=101'
```

In that sample, the first two requests return 25 and one item, both with a total of 26. Check that equal prices follow ID order, including across a page boundary if your data puts a tie there. The third request returns an empty list with the same total, and the fourth returns `400 Bad Request` rather than fetching an oversized group.

The decision to keep `Page` comes from the screen's need to display totals. If the screen later needs only a “load more” action, you can offer next-page information without paying for an exact count. If it needs to browse far into a large catalog, measure deep offsets before promising numbered navigation at any depth.

**Key points**
- Keep filters, sort, and size fixed while advancing from page zero to later pages.
- Verify equal sort values, the last partial page, a page past the end, and invalid input.
- Choose `Page`, `Slice`, or cursor navigation based on what callers need and what the database can afford.
