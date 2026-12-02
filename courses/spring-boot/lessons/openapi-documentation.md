# OpenAPI Documentation

The iOS developer two desks over asks one question a week: what exactly does `POST /api/products` accept? Last month you answered with a screenshot of a Postman tab. That screenshot is still pinned in Slack, and it is now wrong — `price` became a decimal, `sku` was renamed, and the endpoint returns `201` with a `Location` header instead of `200`. The mobile team shipped against the old shape and lost a day to a bug that was never in their code.

This quarter the same question gets a link. `http://catalog.dev/swagger-ui.html` opens Swagger UI, which shows the operations included in the OpenAPI document and their documented request bodies, responses, and schemas. The UI renders a document that springdoc generates at run time from the application's mappings, types, annotations, and configuration.

Then you read the page closely and see what the machine could not know. It promises `200` for a create call that actually returns `201`. It lists the internal endpoints an admin console uses and that no partner should ever see. It cannot tell whether MVC actually applies the documented price constraint when a request reaches the handler.

So the work has two halves: let the tool generate what the code already says, and correct the parts only you know. Both halves are cheap once you can tell them apart.

Three names get mixed up constantly. The OpenAPI Specification defines how to describe HTTP APIs in documents that can be written in JSON or YAML. springdoc-openapi is the Spring library that reads your running application and writes a document in that format. Swagger UI is a web page, shipped as a WebJar, that renders such a document as clickable HTML.

**An OpenAPI document is a machine-readable description of your HTTP API — its paths, operations, parameters, request and response bodies, and status codes — and springdoc-openapi is the library that builds that document from the controllers and types already in your application.**

## The Contract Your API Does Not Have

gRPC has a `.proto` file. SOAP had a WSDL. REST does not prescribe a contract format. Without a machine-readable contract, consumers may depend on prose, examples, or their own observations. That works until two consumers disagree about what the server meant.

An OpenAPI document moves the contract into an artifact:

```yaml
openapi: 3.1.0
info:
  title: Catalog API
  version: 1.4.0
paths:
  /api/products/{id}:
    get:
      operationId: byId
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
            format: uuid
      responses:
        "200":
          description: The product
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Product"
components:
  schemas:
    Product:
      type: object
      required: [id, name, price]
      properties:
        id: { type: string, format: uuid }
        name: { type: string }
        price: { type: number }
```

The `paths` map describes the API surface included in this document. Each key is a path template; its Path Item can contain operations keyed by HTTP method as well as shared metadata such as parameters. Inside an operation you find `operationId`, the `parameters`, the `requestBody` and the `responses` keyed by status code. `components.schemas` holds reusable object types, and `$ref` points into them so a `Product` is described once instead of in every response that returns one.

Generating the document instead of writing it keeps the effort proportional to change. A hand-written file can be kept current through review and testing. By default, springdoc generates its document from the running application, reducing manual updates without verifying the application's behavior.

```mermaid
flowchart LR
    A["Registered MVC mappings, Java types, and annotations"] --> B["springdoc"]
    G["Documentation configuration and customizers"] --> B
    B --> C["OpenAPI document"]
    C --> D["Swagger UI"]
    C --> E["Client generator"]
    C --> F["Gateway importer"]
    C --> H["Contract checks"]
```

1. MVC mappings supply route metadata; Java types and annotations supply details about operations and payloads.
2. springdoc applies documentation configuration and customizers when assembling the document.
3. The output describes the included paths, operations, and schemas.
4. Swagger UI renders the document, not the Java source.
5. A client generator derives an SDK from the documented contract; its types are only as accurate as that contract.
6. A gateway importer can consume documented paths and request shapes.
7. Contract checks can compare the document with a baseline or use it to validate actual responses.

**Key points**
- REST has no interface definition language; OpenAPI fills that gap with a JSON or YAML document.
- The document holds paths, operations, parameters, bodies, responses and reusable schemas.
- One document serves the UI, client generators, gateways and tests.
- A generated document is rebuilt from the code, so it follows route and type changes automatically, but it still needs review for what inference cannot see.

## The Smallest Setup That Produces a Document

### Adding the Dependency

springdoc ships as a set of starters. For a servlet application with Spring MVC you want the `-ui` variant, which brings the document endpoint and the Swagger UI page in one jar.

```xml
<dependency>
    <groupId>org.springdoc</groupId>
    <artifactId>springdoc-openapi-starter-webmvc-ui</artifactId>
    <version>${springdoc.version}</version>
</dependency>
```

Define `springdoc.version` in your POM using a 3.x release listed as compatible with your exact Spring Boot 4 version. Do not use the 2.x line, which targets Boot 3. Incompatible versions can cause missing-class errors or prevent the documentation endpoints from working.

The starter pulls two things: the core API module that builds the document, and the `swagger-ui` WebJar (a JAR containing static web assets) that the page is served from.

### Two Properties That Matter

```yaml
spring:
  application:
    name: catalog-service

springdoc:
  api-docs:
    path: /v3/api-docs
  swagger-ui:
    path: /swagger-ui.html
    operations-sorter: method
    tags-sorter: alpha
```

Both paths are defaults. If you override them, update any consumers or security rules that depend on those paths. `operations-sorter: method` sorts operations by HTTP method within each Swagger UI tag section, and `tags-sorter: alpha` sorts the tag sections alphabetically. Neither setting sorts the generated OpenAPI document.

| Property | Default | What it changes |
| --- | --- | --- |
| `springdoc.api-docs.path` | `/v3/api-docs` | URL of the JSON document |
| `springdoc.swagger-ui.path` | `/swagger-ui.html` | URL that redirects to the UI page |
| `springdoc.packages-to-scan` | unset (no package filter) | Limits eligible operations to the specified packages |
| `springdoc.api-docs.enabled` | `true` | Whether the document endpoint exists |

### A Controller With No OpenAPI Annotations

```java
package com.example.catalog;

import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotBlank;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.math.BigDecimal;
import java.net.URI;
import java.util.List;
import java.util.UUID;

@RestController
@RequestMapping("/api/products")
public class ProductController {

    private final CatalogService catalog;

    public ProductController(CatalogService catalog) {
        this.catalog = catalog;
    }

    @GetMapping
    public List<Product> search(@RequestParam(defaultValue = "0") int page,
                                @RequestParam(defaultValue = "20") int size) {
        return catalog.findPage(page, size);
    }

    @GetMapping("/{id}")
    public ResponseEntity<Product> byId(@PathVariable UUID id) {
        return catalog.findBy(id)
                .map(ResponseEntity::ok)
                .orElseGet(() -> ResponseEntity.notFound().build());
    }

    @PostMapping
    public ResponseEntity<Product> create(@Valid @RequestBody CreateProductRequest request) {
        Product created = catalog.add(request);
        return ResponseEntity.created(URI.create("/api/products/" + created.id())).body(created);
    }
}

record Product(UUID id, String name, BigDecimal price) {
}

record CreateProductRequest(@NotBlank String name, @DecimalMin("0.01") BigDecimal price) {
}
```

```java
package com.example.catalog;

import org.springframework.stereotype.Service;

import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

@Service
public class CatalogService {

    private final Map<UUID, Product> rows = new ConcurrentHashMap<>();

    public List<Product> findPage(int page, int size) {
        return rows.values().stream()
                .sorted(Comparator.comparing(Product::name))
                .skip((long) page * size)
                .limit(size)
                .toList();
    }

    public Optional<Product> findBy(UUID id) {
        return Optional.ofNullable(rows.get(id));
    }

    public Product add(CreateProductRequest request) {
        Product product = new Product(UUID.randomUUID(), request.name(), request.price());
        rows.put(product.id(), product);
        return product;
    }
}
```

Put these two classes under the package scanned by a `@SpringBootApplication` in a project with `spring-boot-starter-webmvc`, `spring-boot-starter-validation`, and the versioned springdoc starter. Start that application, then ask for the document:

```bash
$ curl -s http://localhost:8080/v3/api-docs | jq '.paths | keys'
[
  "/api/products",
  "/api/products/{id}"
]
```

Two paths, from three methods, with no annotation on the class beyond the ones Spring MVC already needed. The document knows `id` is a path variable, `page` and `size` are query parameters with defaults, `CreateProductRequest` has a `name` and a `price`, and `price` is a number. It knows all of that because the handler signatures say so.

Look at what happens when a browser opens the page:

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Server
    B->>S: GET /swagger-ui.html
    S-->>B: 302 Location /swagger-ui/index.html
    B->>S: GET /swagger-ui/index.html and UI assets
    S-->>B: UI HTML and assets
    B->>S: GET /v3/api-docs/swagger-config
    S-->>B: 200 Swagger UI configuration JSON
    B->>S: GET /v3/api-docs
    S-->>B: 200 OpenAPI JSON
```

1. The browser opens the friendly URL and follows the redirect to the UI index.
2. The browser loads the HTML and scripts. With the default setup, the initializer points Swagger UI at `/v3/api-docs/swagger-config`.
3. Swagger UI fetches that configuration. It includes the document URL or grouped document URLs and any configured sorting options.
4. In this single-document example, Swagger UI then fetches `/v3/api-docs` and renders the result.

### Saying What Inference Cannot Know

Springdoc does not execute a handler to discover which status or headers its `ResponseEntity` contains. Document those explicitly, and select what to publish with documentation filters or annotations. Inspect the generated schema before adding overrides: model conversion can infer constraints such as `@DecimalMin`.

```java
package com.example.catalog;

import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.headers.Header;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotBlank;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.math.BigDecimal;
import java.net.URI;
import java.util.UUID;

@Tag(name = "Products", description = "Catalog reads and writes")
@RestController
@RequestMapping("/api/v2/products")
public class AnnotatedProductController {

    private final CatalogService catalog;

    public AnnotatedProductController(CatalogService catalog) {
        this.catalog = catalog;
    }

    @Operation(summary = "Fetch one product",
            description = "Returns 404 when the id is unknown")
    @ApiResponse(responseCode = "200", description = "The product")
    @ApiResponse(responseCode = "404", description = "No product with that id")
    @GetMapping("/{id}")
    public ResponseEntity<Product> byId(
            @Parameter(description = "Product id",
                    example = "6f1b7c1e-0d2a-4a43-9d6e-1f1d2c3b4a59")
            @PathVariable UUID id) {
        return catalog.findBy(id)
                .map(ResponseEntity::ok)
                .orElseGet(() -> ResponseEntity.notFound().build());
    }

    @Operation(summary = "Create a product")
    @ApiResponse(responseCode = "201", description = "Created",
            headers = @Header(name = "Location", description = "URL of the new product"))
    @ApiResponse(responseCode = "400", description = "Validation failed")
    @PostMapping
    public ResponseEntity<Product> create(@Valid @RequestBody CreateProductRequestV2 request) {
        Product product = catalog.add(new CreateProductRequest(request.name(), request.price()));
        return ResponseEntity.created(URI.create("/api/v2/products/" + product.id())).body(product);
    }
}

@Schema(description = "Payload for creating a product")
record CreateProductRequestV2(
        @Schema(description = "Display name", example = "Espresso beans")
        @NotBlank String name,
        @Schema(description = "Price in the store currency", example = "12.50")
        @DecimalMin("0.01") BigDecimal price) {
}
```

The two controllers use different base paths so you can run them side by side. The v2 documentation names the `201`, `400`, and `404` responses, documents `Location`, and supplies examples that Swagger UI can use to construct a sample payload.

Springdoc can infer the numeric minimum from `@DecimalMin`. At run time, `@Valid` and a Bean Validation provider apply that constraint to non-null values. If price is also mandatory, add `@NotNull`. Verify the generated bound and the live validation behavior separately.

**Key points**
- One `-ui` starter gives you the document endpoint and the page; the 3.x line matches Spring Boot 4.
- `springdoc.api-docs.path` and `springdoc.swagger-ui.path` are the two URLs everything else depends on.
- Springdoc can infer types, path variables, request schemas, and many Bean Validation constraints, but it does not infer status codes chosen inside a method body.
- Use `@Schema` to describe a property or override inference when the generated schema needs correction.

## Under the Hood

The name "generated documentation" suggests a build step. In the default setup there is none: springdoc does its work lazily, inside the running application, on the first HTTP request for the document.

### Startup: Beans, Not Documents

During auto-configuration, Boot discovers candidates from classpath resources named `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` and applies their conditions. springdoc's core configuration supplies its configuration properties, documentation mapper provider, and `OpenAPIService`. The UI auto-configuration supplies the UI-specific properties and beans. The documentation mapper is not Boot's application mapper, and `OpenAPIService` provides build and cache support rather than coordinating the entire generation process itself.

The MVC auto-configuration supplies the default API-docs resource, and separate conditional MVC configuration supplies the grouped resource when groups are configured. When Swagger UI is enabled, its MVC configuration supplies the welcome redirect at `springdoc.swagger-ui.path` and the configuration handler under the API-docs path. The default URLs are `/swagger-ui.html` and `/v3/api-docs/swagger-config`.

Boot creates embedded Tomcat in `onRefresh()` and removes its connectors there. During `finishRefresh()`, after singleton initialization, `WebServerStartStopLifecycle` starts the server and the port opens. MVC has already discovered and registered controller mappings. With default lazy generation, that registration does not assemble a generated OpenAPI document, although an application-provided `OpenAPI` bean can already exist.

### The First Request Builds the Document

```mermaid
sequenceDiagram
    participant C as Client
    participant R as MVC OpenAPI resource
    participant S as OpenAPIService
    participant M as MVC handler mappings
    participant V as swagger-core ModelConverters
    participant J as Documentation JSON mapper
    C->>R: GET /v3/api-docs
    R->>S: Look up model for selected locale
    alt Cache miss or caching disabled
        S-->>R: No reusable model
        R->>S: Build base OpenAPI model
        S-->>R: Base model
        R->>M: Collect registered mappings
        M-->>R: RequestMappingInfo to HandlerMethod entries
        R->>V: Resolve Java payload types through springdoc helpers
        V-->>R: Schemas and referenced definitions
        R->>R: Assemble and customize document
        R->>S: Store assembled model for selected locale
    else Cache hit
        S-->>R: Cached model
    end
    R->>J: Serialize OpenAPI model
    J-->>R: JSON bytes
    R-->>C: 200 application/json
```

1. An allowed `GET /v3/api-docs` reaches `OpenApiWebMvcResource` through the applicable filters and MVC interceptors.
2. The resource selects the document and coordinates generation through `AbstractOpenApiResource`. For grouped requests, the group selects its resource; the service cache for that document is keyed by the selected locale.
3. On a miss, `OpenAPIService.build` prepares the base `OpenAPI` model. The resource then collects route metadata and populates operations rather than asking the service to do the whole scan.
4. For annotated MVC routes, `RequestMappingHandlerMapping` exposes a map from `RequestMappingInfo` to `HandlerMethod`. Spring MVC created these registrations during initialization. A registration can carry a bean name rather than a resolved bean instance; distinct mappings can also refer to the same Java method. Springdoc uses this metadata, not Java source parsing.
5. Springdoc filters eligible mappings and combines route, signature, and annotation metadata. Its helpers use swagger-core's `ModelConverters` to resolve payload schemas and referenced definitions. A named component can be shared across operations; schema names are not guaranteed to equal Java class names.
6. The resource customizes the assembled model and stores it through `OpenAPIService` for the selected locale.
7. The resource serializes the model to JSON bytes through springdoc's documentation mapper provider, which selects the mapper for the OpenAPI version. This is not Boot's application-response mapper. A cache hit skips model assembly, not serialization.

With default lazy generation, the build runs on the thread handling the cold documentation request. Concurrent requests to the same resource can wait on springdoc's lock while the model is built. A warm request still goes through HTTP handling and serializes the cached model.

### The Model Tree

The object springdoc builds is the swagger-core model, and its shape explains most of the JSON you see.

```mermaid
classDiagram
    class OpenAPI
    class Info
    class Paths
    class Components
    class PathItem
    class Operation
    class ApiResponses
    class ApiResponse
    class Schema
    OpenAPI --> Info : info
    OpenAPI --> "0..1" Paths : paths
    OpenAPI --> "0..1" Components : components
    Paths --> "0..*" PathItem : entries by path
    PathItem --> "0..*" Operation : operations by HTTP method
    Operation --> "0..1" ApiResponses : responses
    ApiResponses --> "0..*" ApiResponse : response entries
    Components --> "0..*" Schema : schemas by component name
```

1. `OpenAPI` is the root model. Information can come from an `OpenAPI` bean, `@OpenAPIDefinition`, or springdoc defaults.
2. `Paths`, when present, maps path templates to `PathItem` entries.
3. A `PathItem` has optional operation slots for the HTTP methods supported by OpenAPI and can carry shared metadata.
4. An `Operation` can carry an ID, summary, description, parameters, request body, and responses.
5. `ApiResponses` can use exact status codes, ranges such as `2XX`, and `default`. A response has a description and can declare headers and content.
6. `Components` is optional in the document. Its `schemas` map holds definitions by component name.
7. `Schema` can describe primitives, arrays, objects, and other schema constructs, or reference another schema.
8. The arrows show model properties or map entries, not inheritance or exclusive Java object ownership.

When no explicit `operationId` is supplied, springdoc can derive it from the handler method name and suffix IDs to avoid collisions. Renaming a handler can therefore change a regenerated client's method name without changing the URL. Pin published IDs with `@Operation(operationId = "...")` and check the generated SDK if its method names are part of the contract.

### See It Yourself

Ask the endpoint for what you actually care about rather than reading the whole document:

```bash
$ curl -s http://localhost:8080/v3/api-docs | jq '.paths["/api/v2/products/{id}"].get.responses | keys'
[
  "200",
  "404"
]
```

Confirm the content type, because gateways and browsers care:

```bash
$ curl -s -o /dev/null -w '%{http_code} %{content_type}\n' http://localhost:8080/v3/api-docs
200 application/json
```

Set a breakpoint in `OpenAPIService#build`, then request the document on a cold instance. Inspect how the base model is prepared. Step out to `AbstractOpenApiResource` and follow path calculation to see operations added; break in swagger-core's `ModelConverters` to inspect schema resolution.

Start with `--debug` to inspect Boot's condition report for springdoc's core and MVC auto-configurations. Check the MVC handler mappings or request `/v3/api-docs` to verify that the documentation endpoint is actually registered and reachable.

**Key points**
- Startup registers beans and handlers. By default, the first request builds the model for the selected document and locale.
- Annotated MVC routes come from registered handler mappings, subject to springdoc's inclusion rules.
- Springdoc assembles the document, uses swagger-core for schema conversion, and serializes with a separate documentation mapper.
- Renaming a handler can change an inferred `operationId` and the name in a regenerated client.

## Production Concerns and Pitfalls

### Do Not Ship It Open

The document is an inventory of your attack surface: every internal path, every admin endpoint, every field name. Leaving the defaults on in production is the most common mistake in this area, and it is invisible because nothing breaks.

```yaml
# Enabled documentation routes need an explicit production access policy.
springdoc:
  api-docs:
    enabled: true
  swagger-ui:
    enabled: true
```

```yaml
# Right: docs closed in prod, still available in dev and staging
spring:
  config:
    activate:
      on-profile: prod

springdoc:
  api-docs:
    enabled: false
  swagger-ui:
    enabled: false
```

If partners need the document in production, keep it enabled but put it behind authentication and authorization rather than disabling it. The URL matches a path pattern, so the security chain handles it like any other route.

```java
package com.example.catalog;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
public class DocsSecurityConfig {

    @Bean
    SecurityFilterChain api(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(auth -> auth
                        .requestMatchers("/v3/api-docs", "/v3/api-docs/**",
                                "/v3/api-docs.yaml", "/v3/api-docs.yaml/**",
                                "/swagger-ui/**", "/swagger-ui.html")
                        .hasRole("DEVELOPER")
                        .anyRequest().authenticated())
                .httpBasic(Customizer.withDefaults());
        return http.build();
    }
}
```

Add `spring-boot-starter-security` and configure an identity with `ROLE_DEVELOPER` to exercise this example. The matchers protect the redirect, UI assets, UI configuration, and JSON and YAML documentation at their default paths. Update the matchers if you customize the paths. Access to the UI is separate from permission to call an API operation, and Try it out remains subject to the API's security rules.

### Cost, Cache and Drift

With default caching, the first request for a document and locale pays for model generation; matching warm requests reuse that model. A deliberate warm-up can move that cost before user traffic if readiness waits for it. A normal health check does not warm the document. Measure cold and warm latency in your own deployment.

Editing source does not change a running application. With DevTools and a restart triggered by updated classpath files, the new context builds a new document. If a mechanism changes relevant metadata in place without recreating the context, a previously cached document can remain stale.

Document size becomes a real cost for services with very many endpoints: the JSON grows large and Swagger UI renders it slowly. Per-group documents, such as one for public partners and one for internal staff, keep each document smaller. Groups are also the right tool whenever audiences need different subsets, whatever the API's size.

### Check the Document in CI

A generated document still drifts when nobody looks at it. Fetch it in the build, write it to a file, and fail when the file changes without a reviewer.

```mermaid
flowchart TD
    A["Candidate change"] --> B["CI starts the app"]
    B --> C["CI fetches the published document"]
    C --> D["Write candidate spec separately"]
    D --> E{"Diff against committed baseline"}
    E -->|"no diff"| F["Snapshot check passes"]
    E -->|"diff"| G["Snapshot check fails pending review"]
    G --> H["Approve and update baseline, or fix the change"]
    H -->|"rerun CI"| B
```

1. Start the candidate application under a known profile and fetch the document you intend to publish.
2. Save the candidate separately from the committed baseline, then compare the two.
3. No diff means this snapshot check passed; it does not show that the live API behaved identically.
4. A diff requires review. If the change is approved under the compatibility policy, update the baseline and rerun CI. Otherwise, fix the change.

The springdoc Maven plugin can fetch the document from a running application and write it during `integration-test`. Arrange for the application to start separately, for example with the Spring Boot Maven plugin's `start` and `stop` goals before and after integration tests.

**Key points**
- Disable live documentation in production when it is not needed, or authorize access to all enabled document, configuration, and UI routes.
- The default cache reuses assembled models; it does not rebuild them when metadata changes in place.
- Compare a generated candidate with a committed baseline in CI; a textual diff flags changes for review, not necessarily breaks.
- Groups are useful when audiences need different subsets, regardless of API size.

## What OpenAPI Documentation Is NOT

### It Is Not the Behavior

An OpenAPI document can describe business rules and side effects in prose and relate operations with links. It cannot establish that the server follows those rules, that concurrent requests behave as promised, or that a returned `Location` resolves. Check those promises against the running API.

### It Is Not a Test

Spring MVC and springdoc do not compare live responses with the documented schema by default. A returned `name: null` violates `type: string`; an omitted `name` violates a `required` list that includes it. Use an HTTP contract test to detect mismatches, or add runtime response validation if the application needs it.

### It Is Not Swagger UI

Swagger UI is one renderer among several. The document is the contract; the page is a convenience. Replace the page with ReDoc, a custom portal or a client generator, and the document is unchanged. Teams that treat the page as the artifact — screenshotting it, linking to it, protecting it in place of the JSON — lose the machine-readable half of the value.

```mermaid
stateDiagram-v2
    [*] --> InSync
    InSync --> Stale : candidate contract changes without a baseline update
    Stale --> Caught : CI detects a candidate document diff
    Stale --> Misleading : changed API ships with old documentation
    Misleading --> Caught : a discrepancy is reported
    Caught --> InSync : fix the drift or publish an approved matching API and spec
```

1. `InSync` means the document and the API version it describes agree on the documented contract.
2. A candidate with a changed contract and an unchanged baseline is `Stale` relative to that baseline. A handler edit alone need not change the contract.
3. CI can catch the document difference before any consumer sees it. If the changed API ships with old documentation, consumers can be misled.
4. Resolve the discrepancy by fixing the drift or releasing the approved API and matching document together.

**Key points**
- The document can describe rules and behavior but does not enforce them.
- Springdoc does not validate live responses against the schema; contract tests or runtime validation can check them.
- Swagger UI is one consumer of the contract, which can be published as JSON or YAML.
- A CI diff detects changes to the document; runtime checks catch discrepancies a document diff misses.

## Putting It All Together

The loop has four places where work happens, and each has one owner.

```mermaid
flowchart TD
    A["MVC mappings, types, annotations, and configuration"] --> B["springdoc assembles model on demand by default"]
    B --> C["Model cached for this document and locale by default"]
    C --> D["JSON at /v3/api-docs"]
    D --> E["Swagger UI renders the configured document"]
    D --> F["CI captures candidate document"]
    D --> G["Client generator"]
    F --> I["Compare with baseline and review changes"]
    I -->|"approved update"| H["Committed spec baseline"]
```

1. Springdoc combines mappings, types, annotations, and documentation configuration to assemble the model.
2. By default, the first request builds the model for its document and locale; matching requests reuse it and serialize it again.
3. Swagger UI fetches the configured document, rather than accessing the Java cache. Client generators can consume the same document or a published copy.
4. CI captures a candidate separately and compares it with the committed baseline. Update the baseline only after review.

Add the compatible starter and open Swagger UI at its default path. Review status codes, the operations included in the published document, and the inferred validation constraints. Choose which environments and audiences can access the documentation, then commit and review a contract baseline in CI.

The order matters less than the habit: generate first, correct second, gate third. A document generated and never checked is the same liability as the screenshot in Slack, only more convincing.

**Key points**
- Generate from types, correct with annotations, gate with a CI diff.
- Protect the document like an endpoint, because that is what it is.
- The OpenAPI document is the contract artifact; Swagger UI is a viewer.
- Commit the spec so every contract change is a reviewable diff.
