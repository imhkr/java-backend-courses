# Test Slices: Web and Data

You add `GET /products/MUG-42` to a catalog. `MUG-42` is a stock-keeping unit, or SKU: the code the shop uses to identify a product. A known SKU should return HTTP 200 with the product's code and name in JSON. An unknown SKU should return HTTP 404.

Your first test calls the controller as a Java object. It gets the right product, but it still passes when someone changes the route from `/products/{sku}` to `/product/{sku}`. The test never sends a request through Spring's routing code.

A second test gives the catalog a fake database. It passes even when two products share a SKU, because the fake does not enforce the rule that the database should reject duplicates. The failure appears when a real import tries to write both rows.

You could start the whole application for both checks. Instead, start only the part that owns each promise: the web layer for the request and response, and the data layer for the lookup and uniqueness rule. When a check fails, you know which boundary to investigate first.

**A test slice starts a focused Spring application context, the container that creates and connects Spring-managed objects, to exercise one application boundary without starting the whole application.**

## Choose the Boundary

Start by asking what could be wrong even if the Java method returns the expected value. For the catalog route, a request could miss its handler, the wrong URL segment could reach the controller, or the response could have the wrong status or JSON fields. Spring MVC turns servlet requests into controller calls and controller results into responses. Keep it real for those checks.

For a database lookup, the Java method name is not enough evidence. A **repository** is the application's interface for storing and retrieving data. An **entity** is a Java type mapped to database rows. Keep the repository, entity mapping, and database real when you want to test whether a SKU selects the right row or whether a duplicate is rejected.

```mermaid
flowchart TD
    Change["Catalog change"] --> Http["Request and response behavior"]
    Change --> Rows["Lookup and uniqueness"]
    Http --> Web["MVC slice"]
    Rows --> Data["JPA slice"]
    Web --> Mock["Mock catalog service"]
    Data --> Db["Real test database"]
```

1. Start with the **Catalog change** and split it into **Request and response behavior** and **Lookup and uniqueness**. They are different promises even though one production request depends on both.
2. Use the **MVC slice** for **Request and response behavior**. It runs Spring's routing, controller invocation, and response writing.
3. Give the MVC slice a **Mock catalog service**. A mock is a substitute you program with answers; here it supplies a known or unknown SKU without opening a database connection.
4. Use the **JPA slice** for **Lookup and uniqueness**. Jakarta Persistence, abbreviated JPA, defines how Java code manages mapped entities; Hibernate implements it in this example.
5. Give the JPA slice a **Real test database**. It executes SQL and enforces its own constraints. The embedded H2 database used here is a real engine, but it is not PostgreSQL.

The cut goes at the service for the web test. The controller asks the catalog a question, and the test controls the answer so it can isolate HTTP behavior. The cut goes above the repository for the data test. The test calls the repository directly because neither a request nor a controller adds evidence about a uniqueness constraint.

A slice costs more than a test that constructs one Java object: Spring must prepare a context, and the data slice must initialize a database. Pay that cost when Spring or the database owns behavior worth verifying. If the only question is whether a Java function trims a string, neither slice helps.

**Key points**
- Pick the slice by the behavior that could fail, not by the class you changed.
- Keep the implementation of the boundary real and cut dependencies outside it.
- An embedded database proves what that engine and its test schema enforce.

## Build the Slices

The example uses one package, `com.example.catalog`. Put application classes in `src/main/java/com/example/catalog` and test classes in `src/test/java/com/example/catalog`, with each type in its own file. The test starters supply the slice infrastructure and assertion libraries. H2 is test-scoped, and the example deliberately leaves out security so the route tests focus on MVC. If your application uses security, its filters may also affect what your web slice observes.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>catalog-slices</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-jpa</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-jpa-test</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>com.h2database</groupId>
            <artifactId>h2</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

### The Application

The service returns a `ProductView`, a record that defines the fields exposed in JSON. It does not return the entity. That keeps the database identifier out of the HTTP response and lets the two representations change independently.

```mermaid
flowchart TD
    Request["GET /products/MUG-42"] --> Controller["ProductsController"]
    Controller --> Catalog["ProductCatalog"]
    Catalog --> Repo["ProductRepository"]
    Repo --> Db["Database"]
```

1. **GET /products/MUG-42** reaches **ProductsController**. Spring takes `MUG-42` from the URL and supplies it as a method argument.
2. **ProductsController** asks **ProductCatalog** for that SKU. The answer determines whether the controller returns a product or a 404.
3. **ProductCatalog** calls **ProductRepository** and, if it gets an entity back, copies the SKU and name into a `ProductView`.
4. **ProductRepository** queries the **Database** for a matching row. The result travels back up the chain; the database does not decide the HTTP status.

`CatalogApplication` provides the root configuration both tests can discover. The tests use it as a starting point, not as an instruction to load every application component.

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CatalogApplication {
    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }
}
```

`Product` has a generated database identifier and a separate, unique SKU. A database sequence supplies identifiers independently of the insert. We will use that distinction to show why an assigned ID is not proof that a row was written.

```java
package com.example.catalog;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "products")
public class Product {
    @Id
    @GeneratedValue(strategy = GenerationType.SEQUENCE)
    private Long id;

    @Column(nullable = false, unique = true)
    private String sku;

    @Column(nullable = false)
    private String name;

    protected Product() {
    }

    public Product(String sku, String name) {
        this.sku = sku;
        this.name = name;
    }

    public Long getId() {
        return id;
    }

    public String getSku() {
        return sku;
    }

    public String getName() {
        return name;
    }
}
```

Spring Data implements `findBySku` from its name: `findBy` introduces a query, and `Sku` refers to the `sku` property. `Optional` represents the presence or absence of a result.

```java
package com.example.catalog;

import java.util.Optional;

import org.springframework.data.jpa.repository.JpaRepository;

public interface ProductRepository extends JpaRepository<Product, Long> {
    Optional<Product> findBySku(String sku);
}
```

```java
package com.example.catalog;

public record ProductView(String sku, String name) {
}
```

```java
package com.example.catalog;

import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class ProductCatalog {
    private final ProductRepository products;

    public ProductCatalog(ProductRepository products) {
        this.products = products;
    }

    public Optional<ProductView> findBySku(String sku) {
        return products.findBySku(sku)
                .map(product -> new ProductView(product.getSku(), product.getName()));
    }
}
```

The `{sku}` part of the route is a path variable, a named segment of the URL. `ResponseEntity` is Spring's representation of an HTTP response with a status, headers, and an optional body. Its `of` method maps a present value to 200 with a body and an empty value to 404.

```java
package com.example.catalog;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ProductsController {
    private final ProductCatalog catalog;

    public ProductsController(ProductCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/products/{sku}")
    public ResponseEntity<ProductView> findBySku(@PathVariable("sku") String sku) {
        return ResponseEntity.of(catalog.findBySku(sku));
    }
}
```

### The Web Slice

`@WebMvcTest` selects the controller and configures the MVC infrastructure. It does not discover `ProductCatalog` as an ordinary service in this slice. `@MockitoBean` supplies it as a Spring-managed mock, so the controller's constructor still gets its dependency from Spring. `MockMvcTester` lets you send a test request through MVC and assert on the response without opening a server port.

```java
package com.example.catalog;

import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.HttpStatus;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.BDDMockito.given;

@WebMvcTest(ProductsController.class)
class ProductsControllerTest {
    private final MockMvcTester mvc;

    @MockitoBean
    private ProductCatalog catalog;

    @Autowired
    ProductsControllerTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void returnsTheRequestedProductAsJson() {
        given(catalog.findBySku("MUG-42"))
                .willReturn(Optional.of(new ProductView("MUG-42", "Travel mug")));

        assertThat(mvc.get().uri("/products/{sku}", "MUG-42")) // Dispatch through MVC.
                .hasStatusOk()
                .bodyJson()
                .isLenientlyEqualTo("""
                        {"sku":"MUG-42","name":"Travel mug"}
                        """);
    }

    @Test
    void returnsNotFoundForAnUnknownSku() {
        given(catalog.findBySku("NO-SUCH-SKU")).willReturn(Optional.empty());

        assertThat(mvc.get().uri("/products/{sku}", "NO-SUCH-SKU"))
                .hasStatus(HttpStatus.NOT_FOUND);
    }
}
```

The successful response must have both expected fields. A lenient JSON comparison allows additional fields; use a strict comparison if the absence of additional fields is part of the contract. The 404 test checks status only because this endpoint does not promise an error document. Neither test needs to count calls to the mock: the returned response is the behavior the client observes.

### The Data Slice

`@DataJpaTest` loads entities, repositories, and the infrastructure they need, without bringing in the controller or service. A **transaction** groups database operations into a unit that can be committed or rolled back. By default, the data slice runs each test in a transaction and rolls it back afterward. With H2 on the test classpath and no migration tool in this example, Boot uses an embedded database and Hibernate generates the test schema from the mappings.

An `EntityManager` is the JPA interface for working with entities. Its **persistence context** tracks entities that are managed in the current unit of work. Calling `flush` sends pending changes to the database; calling `clear` stops the context from retaining those managed objects. Use them here so the lookup has to reconstruct the product from the row, rather than returning an object already managed by Hibernate.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;

import static org.assertj.core.api.Assertions.assertThat;

@DataJpaTest
class ProductRepositoryTest {
    private final ProductRepository products;
    private final EntityManager entityManager;

    @Autowired
    ProductRepositoryTest(ProductRepository products, EntityManager entityManager) {
        this.products = products;
        this.entityManager = entityManager;
    }

    @Test
    void findsOnlyTheProductWithTheRequestedSku() {
        products.save(new Product("MUG-42", "Travel mug"));
        products.save(new Product("BAG-10", "Canvas bag"));
        products.flush();       // Execute the pending inserts.
        entityManager.clear();  // Read without reusing the saved Java objects.

        assertThat(products.findBySku("MUG-42")).hasValueSatisfying(product -> {
            assertThat(product.getSku()).isEqualTo("MUG-42");
            assertThat(product.getName()).isEqualTo("Travel mug");
        });
        assertThat(products.findBySku("NO-SUCH-SKU")).isEmpty();
    }
}
```

The second product matters. With only one row, a query that accidentally returns every row can appear correct for the successful lookup. Two different rows give the predicate something to exclude. The missing-SKU assertion checks the other outcome at the repository boundary, independently of how the controller expresses it.

**Key points**
- `@WebMvcTest` exercises routing and response conversion with a controlled service answer.
- `@DataJpaTest` exercises a real repository against a real database, without MVC.
- Use test data that can distinguish a correct query from a query that returns too much.

## Under the Hood

### What Spring Builds Before Either Test Runs

JUnit Jupiter uses `SpringExtension` to connect its test lifecycle to Spring's `TestContextManager`. The test annotation tells Spring Boot which slice configuration to use. In the package layout shown here, Boot finds `CatalogApplication` as the application configuration. It applies the slice's component filters and selects the relevant auto-configuration rather than starting the normal application with everything enabled.

On a context cache miss, Spring prepares the bean factory, which holds the definitions and instances of Spring-managed objects. On a compatible cache hit, Spring can reuse that context instead of rebuilding it. The two slice types do not share one context: they ask for different configuration. Reuse also does not mean running all test methods in one database transaction. Context setup and per-test execution have separate lifecycles.

### Web: From the Annotation to the Response

During setup, `BeanOverrideBeanFactoryPostProcessor` handles the override declared by `@MockitoBean`. The default behavior can create a mock bean when no matching bean exists, which is what this slice needs. The mock is registered before Spring creates `ProductsController`, so constructor injection can resolve `ProductCatalog` without constructing the real service.

`RequestMappingHandlerMapping` inspects controller methods during initialization and registers route metadata, including the HTTP method and path pattern. That lookup structure is built once for the context. Which route matches, which value `sku` contains, and what the response says are decided separately for every request.

```mermaid
sequenceDiagram
    participant Test
    participant Mvc as MockMvc
    participant Dispatch as Dispatcher
    participant Ctrl as Controller
    participant Mock as Catalog mock
    Test->>Mvc: Send GET for MUG-42
    Mvc->>Dispatch: Run mock servlet request
    Dispatch->>Ctrl: Invoke handler with SKU
    Ctrl->>Mock: Look up MUG-42
    Mock-->>Ctrl: Return the product view
    Ctrl-->>Dispatch: Return status and body
    Dispatch-->>Mvc: Complete mock response
    Mvc-->>Test: Expose response for assertions
```

1. **Test** submits the GET request through `MockMvcTester`, which uses **MockMvc** to execute it. The URI template becomes a request path containing `MUG-42`.
2. **MockMvc** uses a `MockHttpServletRequest` and a `MockHttpServletResponse` and runs the configured filter chain, if present, into **Dispatcher**. The dispatcher is a test subclass of `DispatcherServlet`; no server thread accepts a network connection.
3. **Dispatcher** asks the handler mapping to find the GET route. It uses `RequestMappingHandlerAdapter` to invoke **Controller**. Within the adapter, `PathVariableMethodArgumentResolver` gets the extracted `sku` from the request so the controller receives `MUG-42` as a string.
4. **Controller** calls **Catalog mock**, which returns the `ProductView` wrapped in an `Optional`, as programmed in the test. This is the point at which the test stops following production code.
5. **Controller** returns a `ResponseEntity` to the MVC machinery represented by **Dispatcher**. `HttpEntityMethodProcessor` handles that return value: it sets the response status and uses an `HttpMessageConverter` to write the body. In this example, the JSON converter uses Jackson 3.
6. **Dispatcher** completes the mock response for **MockMvc**. **MockMvc** exposes the result to **Test**, where the assertions check status and written JSON, not just the Java value returned by the controller.

This endpoint is synchronous, so the test request runs on the calling test thread. The controller method still goes through routing, argument resolution, and return-value handling. That is why the test catches a changed path even though there is no server socket.

### Data: From the Repository Call to SQL and Rollback

At context startup, Hibernate builds the mapping metadata for `Product` and an `EntityManagerFactory`, which creates entity managers. Spring Data's `JpaRepositoryFactory` creates the repository **proxy**, an object implementing `ProductRepository` that routes calls to their implementations. In the default setup, Spring Data resolves the derived `findBySku` query during repository initialization. `PartTreeJpaQuery` represents that query; the actual SKU is bound when the test calls the method.

Before the test method runs, `TransactionalTestExecutionListener` asks `JpaTransactionManager` to start the test transaction. The transaction manager binds an entity manager to the test thread. The repository and the injected `EntityManager` handle both use that same transaction-bound entity manager, so `clear` affects the context that the repository will use for its next lookup.

```mermaid
sequenceDiagram
    participant Test
    participant Tx as Test transaction
    participant Repo as Repository
    participant Hib as Hibernate
    participant Db as H2
    Tx->>Hib: Begin transaction
    Test->>Repo: Save new products
    Repo->>Hib: Persist entities
    Hib->>Db: Get sequence IDs as needed
    Test->>Repo: Flush
    Repo->>Hib: Flush pending changes
    Hib->>Db: Execute inserts
    Test->>Hib: Clear managed entities
    Test->>Repo: Find by SKU
    Repo->>Hib: Execute query with SKU
    Hib->>Db: Run select
    Db-->>Hib: Return matching row
    Hib-->>Repo: Materialize product
    Repo-->>Test: Return optional product
    Tx->>Hib: Roll back transaction
    Hib->>Db: Roll back writes
```

1. **Test transaction** begins the database unit of work through **Hibernate** before **Test** saves any products. The transaction manager associates it with the current thread.
2. **Test** calls **Repository** to save the products. `SimpleJpaRepository.save` sees that their IDs are null and calls `EntityManager.persist`. **Hibernate** obtains IDs from a sequence in **H2** as needed and schedules inserts. Getting an ID does not require inserting the corresponding product row.
3. **Test** asks **Repository** to flush. `SimpleJpaRepository.flush` calls `EntityManager.flush`. **Hibernate** processes pending work from its `ActionQueue` and submits the inserts to **H2** through JDBC, the Java database interface. H2 now has rows visible to this transaction, but the transaction has not committed.
4. **Test** clears the managed entities in **Hibernate**. This removes them from its persistence context, which keeps an identity map keyed by entity type and identifier. Clearing does not erase rows already sent to the database.
5. **Test** calls **Repository** with the SKU. The repository runs the derived query through **Hibernate**, which binds the value and sends a select to **H2**.
6. **H2** returns a matching row. **Hibernate** constructs the mapped product, and **Repository** returns it to **Test** in an `Optional`. The same query with an unknown SKU yields no row and an empty `Optional`.
7. **Test transaction** asks **Hibernate** to roll back. The rollback reaches **H2**, which discards the test's writes. Executing an insert and keeping it after the test are separate events.

A derived query can issue SQL even if its result is already managed. The reason for `clear` is not to force `findBySku` to send a select; it is to prevent Hibernate from satisfying the mapped result with an existing managed object. That distinction matters when the assertion is meant to verify the trip from Java fields to a row and back.

### See It Yourself

Set a breakpoint in `DispatcherServlet.doDispatch` and run the successful controller test. Follow the handler into `ProductsController.findBySku`. When you stop there, the request path has already been matched and the path variable resolved. If you call the controller directly, the dispatch breakpoint is never reached.

For the data test, stop in `SimpleJpaRepository.save`, then in Hibernate's `SessionImpl.flush`. Step through the explicit flush and compare when the product gets its ID with when the insert runs. To inspect route matching and JDBC parameter binding without a debugger, add the following to `src/test/resources/application.yml`. Keep bind logging local: parameter values can contain sensitive data.

```yaml
logging:
  level:
    "org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping": TRACE
    "org.hibernate.orm.jdbc.bind": TRACE
```

**Key points**
- Spring builds route metadata and repository infrastructure at context startup; request paths and query values arrive at execution time.
- MockMvc reaches the real MVC dispatcher without going through a server socket.
- The data test's thread-bound transaction joins repository calls, flush, lookup, and rollback.

## Make Failures Visible

### A Java Call Is Not a Request

This direct test is wrong **as a route test**. It can verify the controller's Java-level branching, but the call does not use `@GetMapping`, path-variable resolution, or JSON conversion.

```java
package com.example.catalog;

import java.util.Optional;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.BDDMockito.given;
import static org.mockito.Mockito.mock;

class DirectProductsControllerTest {
    @Test
    void inspectsTheJavaReturnValueOnly() {
        var catalog = mock(ProductCatalog.class);
        var view = new ProductView("MUG-42", "Travel mug");
        given(catalog.findBySku("MUG-42")).willReturn(Optional.of(view));

        var response = new ProductsController(catalog).findBySku("MUG-42"); // No dispatch.

        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        assertThat(response.getBody()).isEqualTo(view);
    }
}
```

The right check is the request in `ProductsControllerTest`. Change the controller's mapping to `/product/{sku}` and the direct call still succeeds; the MVC test no longer gets 200 at `/products/MUG-42`. If instead the MVC slice fails to start because a controller dependency is missing, supply the intended collaborator at the slice boundary. Importing the service and its repository just to satisfy the constructor changes what the test starts and what a failure means.

### A Generated ID Is Not an Insert

The **flush** is the point at which this test makes the database evaluate the pending insert. If you only call `save`, Hibernate can assign an ID and queue the insert, then roll the test back before the database ever sees the duplicate row.

```mermaid
flowchart TD
    Save["Save with a sequence ID"] --> Pending["Insert is pending"]
    Pending --> Flush["Explicit flush before rollback?"]
    Flush -->|No| Skip["Rollback without testing the insert"]
    Flush -->|Yes| Insert["Database executes the insert"]
    Insert --> Unique["Database checks SKU uniqueness"]
```

1. **Save with a sequence ID** gives the Java object an identifier and leaves the **Insert is pending** work for Hibernate to execute later.
2. **Explicit flush before rollback?** is the decision this example controls. Neither branch runs a query that could trigger a flush before reaching that decision.
3. On **No**, the test reaches **Rollback without testing the insert**. A successful call to `save` does not prove the row passed the database constraint.
4. On **Yes**, **Database executes the insert** and **Database checks SKU uniqueness**. The duplicate is rejected even though the test never commits.

The next test is deliberately disabled. It shows how an assertion can pass while observing the wrong thing: a distinct ID for a conflicting row.

```java
package com.example.catalog;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;

import static org.assertj.core.api.Assertions.assertThat;

@DataJpaTest
@Disabled("Demonstrates a false positive without a flush")
class UnflushedDuplicateTest {
    private final ProductRepository products;

    @Autowired
    UnflushedDuplicateTest(ProductRepository products) {
        this.products = products;
    }

    @Test
    void mistakesDifferentIdsForTwoStoredRows() {
        var first = products.save(new Product("MUG-42", "Travel mug"));
        var second = products.save(new Product("MUG-42", "Spare mug"));

        assertThat(second.getId()).isNotEqualTo(first.getId()); // IDs do not prove inserts.
    }
}
```

For the real check, write the first row and then force the second insert inside the assertion. `DataIntegrityViolationException` is Spring's exception for database integrity failures. Both products have valid names and the same SKU, so the duplicate is the condition this test introduces.

```java
package com.example.catalog;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.dao.DataIntegrityViolationException;

import static org.assertj.core.api.Assertions.assertThatThrownBy;

@DataJpaTest
class ProductUniquenessTest {
    private final ProductRepository products;

    @Autowired
    ProductUniquenessTest(ProductRepository products) {
        this.products = products;
    }

    @Test
    void rejectsADuplicateSku() {
        products.saveAndFlush(new Product("MUG-42", "Travel mug"));

        assertThatThrownBy(() ->
                products.saveAndFlush(new Product("MUG-42", "Spare mug"))) // Reach the constraint.
                .isInstanceOf(DataIntegrityViolationException.class);
    }
}
```

Leave rollback to the test infrastructure after the expected database exception. Do not assume you can keep using the transaction: in PostgreSQL, a statement error can leave it aborted until rollback. Also, a flush is not a commit. If the production behavior is checked only at commit, such as a deferred constraint, use a test that actually commits and cleans up afterward.

### Match the Database to the Risk

The H2 test proves the rule on the schema Hibernate generates for H2. If you manage the PostgreSQL schema with versioned SQL changes called **migrations**, the production table must have the same rule in those migrations. The entity annotation does not repair a missing constraint in a migration-managed database. For a table that does not already enforce uniqueness, the rule could be expressed as:

```sql
ALTER TABLE products
    ADD CONSTRAINT uk_products_sku UNIQUE (sku);
```

Run the relevant slice against a disposable PostgreSQL database initialized with the production migrations when the risk is a missing constraint, a PostgreSQL-specific query, or a difference in database behavior. Keep H2 for fast checks whose claims do not depend on those details.

Under load, two imports on different connections can both find no `MUG-42` before either inserts it. A preliminary lookup cannot enforce uniqueness across transactions; the database constraint makes the decision. In PostgreSQL, an insert may wait for a competing transaction to finish, holding a connection while other requests queue. The single-transaction H2 test checks rejection of a duplicate, not waiting behavior, connection usage, or what the application does when the second request fails.

**Key points**
- Assert through the boundary that owns the behavior: MVC for routes, the database for constraints.
- Put the flush inside the exception assertion when the failure belongs to the SQL write.
- Use the production database engine and migrations when a test's claim depends on them.

## What Test Slices Are NOT

Choose a test by what must be real for a failure to mean something. A full context test loads the application's normal configuration. A live HTTP test also starts a server that accepts requests on a socket. Those are separate choices: a full context test does not have to open a port.

```mermaid
flowchart TD
    Question["What must be real?"] --> Unit["One object: unit test"]
    Question --> Slice["One Spring boundary: test slice"]
    Question --> Full["Application wiring: full context test"]
    Question --> Live["Server socket: live HTTP test"]
```

1. Begin with **What must be real?** For a computation in **One object: unit test**, construct that object directly. Container startup would not add evidence.
2. For **One Spring boundary: test slice**, start just the infrastructure required to test that boundary, as the MVC and JPA examples do.
3. For **Application wiring: full context test**, start the normal configuration so its real components must be created and connected together.
4. For **Server socket: live HTTP test**, send a request over a real connection. The test can then observe server behavior that an in-process request cannot.

### A Unit Test

A unit test can check the mapping from `Product` to `ProductView` with a repository substitute and no Spring context. A slice earns its extra setup cost when the behavior under test involves Spring configuration or infrastructure. Do not start MVC just to test the constructor of a record.

### A Full Application Startup Check

Both slices can pass while the normal application fails to start. The web slice supplies a mock catalog, and the data slice never creates the catalog service. Neither proves that the application's real controller, service, and repository can be connected under its deployment configuration. Use a full context test for that claim instead of adding imports until a slice starts most of the application.

### A Live HTTP Test

MockMvc writes to a mock servlet response. It cannot tell you whether the server accepts a connection, whether a gateway forwards the path correctly, or whether a client observes a network timeout. Use a live HTTP test when the socket or an intervening network component is part of the behavior. For a route or JSON regression inside MVC, the slice usually gives you a more direct answer.

**Key points**
- Plain Java behavior does not need a Spring context.
- Passing slices do not prove that the normal application starts.
- Mock servlet dispatch and a real network request answer different questions.

## Putting It All Together

For a change that touches the catalog route and SKU storage, run the two slice types before adding a broader test. Each name tells you what a failure would mean. `ProductsControllerTest` checks the client's request and response. `ProductRepositoryTest` checks which row comes back. `ProductUniquenessTest` checks where the duplicate is rejected.

```mermaid
flowchart TD
    Change["Route and storage change"] --> Web["Run MVC slice"]
    Web --> Data["Run JPA slice"]
    Data --> Risk["Any claim left untested?"]
    Risk -->|Yes| Target["Add a check for that claim"]
    Risk -->|No| Keep["Keep the slices focused"]
```

1. For a **Route and storage change**, **Run MVC slice** to check that a known SKU produces the expected JSON and an unknown SKU produces 404.
2. Then **Run JPA slice** to check that the repository finds the intended row and the database rejects another row with the same SKU.
3. Ask **Any claim left untested?** Consider specifically whether the change also depends on normal application wiring, a production migration, or a real server connection.
4. On **Yes**, **Add a check for that claim** at the boundary that can observe it. On **No**, **Keep the slices focused** rather than loading components unrelated to either promise.

Run the three boundary tests with Maven:

```bash
mvn -Dtest=ProductsControllerTest,ProductRepositoryTest,ProductUniquenessTest test
```

You can check the value of those tests by temporarily breaking one promise at a time. Change `/products/{sku}` to `/product/{sku}`: the successful web lookup should fail, and the repository tests should be unaffected. Restore the route and remove `unique = true` from the entity mapping: on the generated H2 schema, the duplicate test should fail because the second insert no longer throws. Restore the constraint afterward. The point is to see each test fail for the reason its name describes.

When a future change only renames a JSON field, start with the web slice. When a change modifies the query or the schema, start with the data slice. If it changes how the actual service and repository are wired together, add a startup check. A useful suite makes those choices explicit so that a red test tells you where to look.

**Key points**
- Give each slice a concrete promise that can fail independently.
- Use a small deliberate break to confirm the test sees the failure you care about.
- Add broader checks for missing evidence, not simply because the application has more layers.
