# Resources and Resource Loading

The shipping service charges 450 cents for a `LOCAL` delivery. The rate comes from a small text file, `shipping/fees.txt`. On your laptop, the service reads the file and every test passes. The release fails before it can take its first order.

The difference is where the build puts the bytes. The *classpath* is the set of directories and archives the application can search for classes and bundled data. On your laptop, the catalog sits in a directory on that classpath. In the release, it sits inside an executable JAR, an archive you start with `java -jar`. The catalog is still there, but it no longer has a filesystem path of its own.

Operations has a second requirement: change the rate without rebuilding the JAR. Putting every catalog inside the archive would solve packaging but make a price change a code release. Putting every catalog outside the archive would make even a local run depend on a separately provisioned file.

The fix is to ship a default and let deployment configuration select a replacement. The service opens whichever source was selected, validates its contents at startup, and answers quotes from the validated data. Changing where the bytes live does not change the parser.

**Spring resource loading turns a location string into a `Resource`, a handle you can use to open bytes without requiring them to live in a standalone filesystem file.**

## Choose a Location, Not a File

The first decision is where the catalog belongs. A default that changes with the application belongs on the classpath. A catalog that operations changes independently belongs in an external file. In either case, the shipping code needs the same thing: a stream of bytes to read.

A *location* is a string that tells Spring where to look. The prefix states how to interpret it. `classpath:shipping/fees.txt` names an entry relative to a classpath root. `file:///opt/shipping/fees.txt` is a file URI: a standard way to name a local file by its absolute path. A `ResourceLoader` interprets the location, and a `Resource` represents the result. The `InputStream` you open from the resource is the JDK abstraction for reading its bytes.

```mermaid
flowchart LR
    L["Catalog location"] --> R["ResourceLoader"]
    R -->|classpath| C["Classpath handle"]
    R -->|file| F["File handle"]
    C --> S["InputStream"]
    F --> S
```

1. **Catalog location** supplies the configured string to **ResourceLoader**.
2. For a `classpath:` location, **ResourceLoader** returns a **Classpath handle** for a named entry on the application classpath.
3. For a `file:` location, **ResourceLoader** returns a **File handle** for the specified file URI.
4. Opening the **Classpath handle** produces an **InputStream** if the entry can be read. It might be backed by a directory or by an archive.
5. Opening the **File handle** also produces an **InputStream** if the file can be read. The parser does not need to know which route produced it.

Keep location resolution and content access separate. For these two built-in location types, `getResource(...)` creates a handle; it does not prove the target exists or open the catalog. A typo can produce a perfectly valid `Resource` object that fails when you call `getInputStream()`. That separation lets Spring represent a location without performing I/O just to hand it to another component.

Prefer explicit prefixes in deployment settings. A bare `shipping/fees.txt` leaves interpretation to the resource loader and, in an application context, can depend on the kind of context. A leading slash alone does not mean “open this absolute operating-system path.” Using `file:` or `classpath:` makes the choice visible to someone reviewing the deployment.

`classpath:` is a lookup for one entry, not a merge rule. If two dependencies carry the same path, class-loader lookup selects a match; Spring does not combine their text. Put application-owned resources under a distinctive directory and avoid relying on which duplicate wins.

**Key points**
- Configure `classpath:` for packaged data and `file:` for an external file.
- `getResource(...)` gives you a handle, not evidence that the bytes are readable.
- Open a stream when the consumer only needs bytes; ask for a file only when a file is part of the contract.

## Load the Catalog Once

Put the default catalog at `src/main/resources/shipping/fees.txt`. Each row names a delivery zone and its fee in cents. This is application data, not a Spring settings file.

```text
LOCAL=450
REGIONAL=850
REMOTE=1400
```

Use `src/main/resources/application.yml` to select the default. Spring Boot makes application settings available through the `Environment`, the interface for looking up effective property values. The property contains a location, not the contents of the catalog.

```yaml
shipping:
  catalog:
    location: "classpath:shipping/fees.txt"
```

The application builds a *snapshot*: an immutable set of rates read and validated at one point in time. It exposes the snapshot as a Spring bean, an object managed by the application context. The context supplies that object to the controller through its constructor, so a quote does not need to locate, open, or parse anything.

```mermaid
flowchart TD
    Y["application.yml"] --> P["Effective property"]
    P --> B["shippingCatalog bean method"]
    B --> S["ShippingCatalog snapshot"]
    S --> Q["ShippingQuoteController"]
```

1. **application.yml** supplies the bundled default for the **Effective property**. A higher-priority deployment setting can replace that value.
2. The **shippingCatalog bean method** reads the **Effective property** and uses it to select a resource.
3. The **shippingCatalog bean method** opens and validates the resource through the parser, producing the **ShippingCatalog snapshot** only if the entire catalog is valid.
4. The context passes the **ShippingCatalog snapshot** to **ShippingQuoteController**, which uses it for every quote.

In `ShippingApplication.java`, declare the factory method. Spring supplies the `Environment` and `ResourceLoader` parameters. If the property itself is missing, `getRequiredProperty(...)` fails before the application attempts to open anything.

```java
package com.example.shipping;

import java.io.IOException;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.core.env.Environment;
import org.springframework.core.io.Resource;
import org.springframework.core.io.ResourceLoader;

@SpringBootApplication(proxyBeanMethods = false)
public class ShippingApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShippingApplication.class, args);
    }

    @Bean
    ShippingCatalog shippingCatalog(Environment environment, ResourceLoader resources)
            throws IOException {
        String location = environment.getRequiredProperty("shipping.catalog.location");
        Resource resource = resources.getResource(location); // Resolve, but do not open.
        return ShippingCatalog.load(resource);
    }
}
```

In `ShippingCatalog.java`, accept a `Resource` rather than a location string. That keeps the parser independent of deployment and lets a test supply bytes directly. The reader decodes UTF-8 explicitly. The try-with-resources statement closes the reader and its underlying stream whether parsing succeeds or fails.

```java
package com.example.shipping;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.OptionalInt;

import org.springframework.core.io.Resource;

public final class ShippingCatalog {

    private final Map<String, Integer> fees;

    private ShippingCatalog(Map<String, Integer> fees) {
        this.fees = Map.copyOf(fees);
    }

    public static ShippingCatalog load(Resource resource) throws IOException {
        Map<String, Integer> fees = new HashMap<>();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                resource.getInputStream(), StandardCharsets.UTF_8))) { // Read bytes, not a path.
            int lineNumber = 0;
            for (String line; (line = reader.readLine()) != null; ) {
                lineNumber++;
                if (line.isBlank()) {
                    continue;
                }

                String[] fields = line.split("=", -1);
                if (fields.length != 2 || !fields[0].matches("[A-Z][A-Z0-9_]*")) {
                    throw invalid(resource, lineNumber, "expected ZONE=fee");
                }

                int fee;
                try {
                    fee = Integer.parseInt(fields[1]);
                } catch (NumberFormatException exception) {
                    throw new IOException(
                            invalid(resource, lineNumber, "fee is not a valid int").getMessage(),
                            exception);
                }

                if (fee < 0) {
                    throw invalid(resource, lineNumber, "fee must not be negative");
                }
                if (fees.putIfAbsent(fields[0], fee) != null) {
                    throw invalid(resource, lineNumber, "duplicate zone " + fields[0]);
                }
            }
        }
        if (fees.isEmpty()) {
            throw new IOException("Empty catalog: " + resource.getDescription());
        }
        return new ShippingCatalog(fees);
    }

    public OptionalInt feeFor(String zone) {
        Integer fee = fees.get(zone);
        return fee == null ? OptionalInt.empty() : OptionalInt.of(fee);
    }

    private static IOException invalid(Resource resource, int lineNumber, String reason) {
        return new IOException(resource.getDescription() + ", line " + lineNumber + ": " + reason);
    }
}
```

In `ShippingQuoteController.java`, use the catalog rather than the resource. An unknown zone returns HTTP 404. It is not treated as a zero-cent quote, because zero is a valid configured fee and must mean something different from “not found.”

```java
package com.example.shipping;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public final class ShippingQuoteController {

    private final ShippingCatalog catalog;

    public ShippingQuoteController(ShippingCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/shipping/fee/{zone}")
    public int fee(@PathVariable("zone") String zone) {
        return catalog.feeFor(zone).orElseThrow( // Requests use the snapshot, not the source.
                () -> new ResponseStatusException(HttpStatus.NOT_FOUND, "Unknown shipping zone"));
    }
}
```

**Key points**
- Put the location in `application.yml`; keep the catalog contents in a separate resource.
- Let the parser accept a `Resource`, own the stream, and publish data only after validation.
- Inject parsed data into request handlers, not a location they must reopen.

## Under the Hood

Follow the default location from `application.yml` to `GET /shipping/fee/LOCAL`. Two distinct systems participate. Spring Boot reads application configuration and prepares the effective property values before the context refreshes. *Refresh* is the startup phase in which Spring prepares the bean factory, creates ordinary eager singletons, and starts lifecycle components. The resource lookup for this catalog happens inside that phase, not when Boot reads the YAML.

The bean factory is the part of the context that creates and stores managed objects. During preparation, `AbstractApplicationContext.prepareBeanFactory(...)` registers the context itself as a value the factory can supply for a `ResourceLoader` dependency. The context also makes its `Environment` available as a bean. As a result, the two parameters of `shippingCatalog(...)` refer to objects Spring has already prepared; your factory method does not construct a second loader or read a second copy of `application.yml`.

Spring reads the `@Bean` method as a bean definition, which is a recipe for creating an object. During eager singleton creation, `DefaultListableBeanFactory` uses that recipe to call the method with its resolved arguments. A *singleton* here means one managed instance for that bean definition in this bean factory, not one instance across the JVM or across service replicas.

```mermaid
sequenceDiagram
    participant F as Factory
    participant C as Config
    participant A as Context
    participant S as Catalog
    participant R as Handle
    F->>C: Call shippingCatalog
    C->>C: Read effective location
    C->>A: getResource with location
    A->>R: Construct ClassPathResource
    A-->>C: Return handle
    C->>S: Load catalog with handle
    S->>R: getInputStream
    R->>R: Ask class loader for bytes
    R-->>S: Return stream
    S-->>C: Return validated snapshot
    C-->>F: Return bean instance
```

1. **Factory** calls `shippingCatalog(...)` on **Config**, the `ShippingApplication` configuration object, with the resolved arguments.
2. **Config** asks the `Environment` for the effective location. In this run it receives `classpath:shipping/fees.txt`.
3. **Config** calls `getResource(...)` on **Context**, the application context serving as the injected `ResourceLoader`.
4. **Context** uses `DefaultResourceLoader` behavior to recognize `classpath:` and construct **Handle**, a `ClassPathResource` for `shipping/fees.txt`.
5. **Context** returns **Handle** to **Config**. The catalog stream has not been opened.
6. **Config** calls `ShippingCatalog.load(...)`, shown as **Catalog**, with **Handle**.
7. **Catalog** calls `getInputStream()` on **Handle** to start reading the source.
8. **Handle** uses its class-loader reference to look up the entry and open it. The class loader is the JVM-side object that resolves names for classes and bundled resources.
9. **Handle** returns the stream to **Catalog**. If the entry cannot be opened, the method throws instead and there is no stream to parse.
10. **Catalog** decodes the stream, validates the rows into a map, closes the reader, and returns the immutable snapshot to **Config**.
11. **Config** returns the bean instance to **Factory**. Spring completes bean creation and makes the singleton available to its dependents.

The prefix branch explains why the development run and the packaged run can use identical code. `AbstractApplicationContext` extends `DefaultResourceLoader`. For this `classpath:` location, `DefaultResourceLoader.getResource(...)` constructs a `ClassPathResource` from the name after the prefix and the loader's class loader. The handle holds the information needed to look up the name later; it does not hold the catalog bytes.

When `ClassPathResource.getInputStream()` runs on that handle, it uses `ClassLoader.getResourceAsStream(...)`. In the development run, the result can be backed by a file under the compiled resources directory. In the executable JAR run, Boot's launcher makes `BOOT-INF/classes` visible to the application class loader. The archive reader supplies the entry's byte stream and decompresses the bytes if necessary. If the class loader cannot supply a stream, `ClassPathResource` reports a `FileNotFoundException`. There is no conversion to an operating-system file in either successful path.

The external override changes one step. A `file:` URL takes the file URL branch of `DefaultResourceLoader.getResource(...)`, which returns a `FileUrlResource`. Opening that handle reads from the specified file. The parser still receives an `InputStream`, and its UTF-8 decoding, validation, and lifetime rules do not change.

With ordinary eager startup, the lookup and read run on the thread refreshing the context. Creating a resource handle does not start a worker or schedule a background read. If the read blocks, startup blocks. In the default embedded Tomcat arrangement, Boot creates the server during `onRefresh()` but removes its connectors at that stage. The listening port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after eager singleton creation. A catalog failure therefore prevents this service from accepting quotes rather than leaving a live endpoint with an empty catalog.

Once startup completes, servlet request threads share the same catalog bean. The parsed fees live in a `Map.copyOf(...)` result in JVM memory. Each request reads the map and returns a fee or reports an unknown zone. It does not traverse the classpath, allocate a reader, or contend for access to an open file handle.

### See It Yourself

Set a breakpoint in `DefaultResourceLoader.getResource(...)` with the condition `"classpath:shipping/fees.txt".equals(location)`. Start the default application. Step out and inspect the returned `ClassPathResource`, then continue to a breakpoint in `ClassPathResource.getInputStream()`. The second stack trace contains `ShippingCatalog.load(...)`; the resource lookup breakpoint occurred before any bytes were read.

Send several requests to `/shipping/fee/LOCAL` after startup. Neither catalog breakpoint should fire again. Then restart with the external-file override from the last section. The factory method and parser still run, but the classpath stream breakpoint is no longer on the catalog's path.

**Key points**
- Boot prepares the property value; the bean factory calls your method; the resource loader interprets the location.
- Constructing a `ClassPathResource` and opening its stream are separate steps.
- Eager startup pays the I/O and validation cost once per application context, before requests use the snapshot.

## Production Failure Modes

The first common failure is assuming that readable means file-backed. The second is assuming that, because a resource can be reopened, reopening it on every request is a good update strategy. Both mistakes can survive local testing.

```java
package com.example.shipping;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.OptionalInt;

import org.springframework.core.io.Resource;

public final class CatalogAntiPatterns {

    private CatalogAntiPatterns() {
    }

    public static String readAsFile(Resource resource) throws IOException {
        return Files.readString(
                resource.getFile().toPath(), StandardCharsets.UTF_8); // Fails for a JAR entry.
    }

    public static OptionalInt feeForEveryRequest(Resource resource, String zone)
            throws IOException {
        return ShippingCatalog.load(resource).feeFor(zone); // Reopens and reparses for every quote.
    }
}
```

The first method can work against an expanded build directory and fail against the same resource in a JAR. `getFile()` asks for a filesystem object, not for a stream over an archive entry. Use the `getInputStream()` line in `ShippingCatalog.load(...)` instead. If your real requirement is to rename a local file or perform another filesystem operation, require a local `Path` explicitly. Do not advertise support for arbitrary resources when your consumer needs a file.

The second method repeats opening, decoding, validating, and copying work for every order. Under concurrent load, the cost grows with both request rate and catalog size. Request threads can block on storage while each request allocates its own temporary map. Worse, a permissions change or an incomplete file replacement can take down prices in the middle of otherwise healthy traffic. The controller's snapshot lookup avoids both costs.

```mermaid
flowchart TD
    S["Service starts"] --> V["Read and validate"]
    V -->|valid| P["Publish snapshot"]
    V -->|missing or invalid| F["Fail startup"]
    P --> Q["Quote requests"]
    Q --> M["Map lookup"]
```

1. **Service starts** and reaches **Read and validate** while creating the catalog bean, before it accepts traffic.
2. When **Read and validate** succeeds, **Publish snapshot** makes the completed catalog available for injection.
3. When **Read and validate** cannot open or parse the source, **Fail startup** leaves no usable bean and no endpoint serving unvalidated fees.
4. After **Publish snapshot** and successful context startup, **Quote requests** can use the injected catalog.
5. Each of those **Quote requests** performs a **Map lookup** rather than reading the source again.

Do not add an `exists()` check as a guarantee. Checking and opening are separate operations; a file can be removed, replaced, or made unreadable between them. The check can also incur I/O of its own. Open the resource directly and report the actual failure. For the parser, a resource description and a line number are more useful than a generic “catalog unavailable” message.

Treat the location as deployment input, not request input. Generic resource loaders can recognize more than the two prefixes used here, including network URLs. The sample relies on trusted deployment configuration; the parser is not an access-control check. If a customer chooses among catalogs, accept an identifier and map it to approved data instead of giving the customer control over a location string. If the catalog must come from a remote service, use a client with explicit timeouts and response-size limits rather than making startup depend on an unrestricted resource read.

A snapshot trades startup time and memory for predictable quote handling. Each replica reads and stores its own copy; the temporary parse map and the immutable copy can coexist while the bean is built. That is a good trade for a small rate catalog. For data that is large or changes continuously, use storage designed for querying and updating it rather than filling process memory from a deployment file.

**Key points**
- A classpath resource can be readable without being a filesystem file.
- Opening and parsing on the request path multiplies I/O, allocation, and failure exposure.
- Keep locations under deployment control, and choose snapshots only for data that fits their cost and update model.

## What Resource Loading Is NOT

### Not a Property Source

A *property source* is a named collection of settings that the `Environment` can consult. Boot loads `application.yml` into its configuration system. Your call to `getResource(...)` does not register another property source, and opening the resource does not bind any of its contents to a bean.

In the example, `shipping.catalog.location` is a setting. `LOCAL=450` is application data. They have different validation rules and different consumers. Even if you named the data file `fees.properties`, opening it as a resource would not make `LOCAL` an environment property.

### Not a Substitute for Pattern Resolution

`ResourceLoader.getResource(...)` answers a single-location question. To discover contributions from several JARs, use `ResourcePatternResolver.getResources(...)`. A *contribution* here is a file that a dependency intentionally includes under an agreed name. In this resolver, `classpath*:` asks for all matching resources rather than the single entry selected by `classpath:`.

```mermaid
flowchart TD
    P["Exact classpath* location"] --> R["Pattern resolver"]
    R --> A["JAR A resource"]
    R --> B["JAR B resource"]
    A --> S["Resource array"]
    B --> S
```

1. **Exact classpath* location** tells **Pattern resolver** to look for the same name across available classpath locations.
2. **Pattern resolver** finds **JAR A resource** because JAR A contains that exact entry.
3. **Pattern resolver** also finds **JAR B resource** because JAR B independently contains that entry.
4. **JAR A resource** contributes a handle to the **Resource array** without parsing its contents.
5. **JAR B resource** contributes a separate handle to the **Resource array**. The diagram shows membership, not a guaranteed result order or a merge policy.

If you add a contribution mechanism, keep it separate from the one-catalog configuration. This helper finds handles; its caller decides what zero matches means and how to handle conflicts. A Spring application context implements `ResourcePatternResolver`, so a caller can pass the context without constructing a separate search mechanism.

```java
package com.example.shipping;

import java.io.IOException;

import org.springframework.core.io.Resource;
import org.springframework.core.io.support.ResourcePatternResolver;

public final class CatalogContributions {

    private CatalogContributions() {
    }

    public static Resource[] find(ResourcePatternResolver resolver) throws IOException {
        return resolver.getResources(
                "classpath*:META-INF/shipping/fees.txt"); // All matches for one exact name.
    }
}
```

For an exact `classpath*:` name, Spring's `PathMatchingResourcePatternResolver` searches non-system modules in the boot layer, when applicable, and uses class-loader resource enumeration for the classpath portion. A wildcard adds work: the resolver locates non-wildcard roots, then matches paths in directories or archive entries. Prefer exact names when the format allows it. If you need wildcards, anchor them under a real directory and verify discovery from the packaged application; archive roots are not equivalent to directories in an IDE run. Do not use discovery order to resolve duplicate rates.

### Not a Cache or Reload Policy

A resource handle is not a cache of the source bytes. Reopening a file-backed resource can observe a changed file. Reopening a classpath resource generally reads from the same deployed artifact, and not all `Resource` implementations are repeatable: an `InputStreamResource` can represent an already-open, single-use stream.

The snapshot is stable because the service reads once, copies the map, and discards the stream. Editing the external file will not update a running process. If you need live updates, give them a separate design: validate an entire candidate before publishing it, keep the previous snapshot if validation fails, and define how replicas converge. A stream abstraction makes the file readable; it does not make a price rollout consistent.

**Key points**
- Reading a resource does not add its contents to the `Environment`.
- Use `ResourcePatternResolver` for discovery, and define duplicate and ordering rules yourself.
- Caching, repeatability, and live reload are distinct from locating a resource.

## Putting It All Together

Test the behavior at the boundary where it can fail. A parser test can prove that the loader accepts valid bytes and rejects duplicate zones. It cannot prove that your build packaged the default, that a local override wins, or that a broken deployment stops before serving quotes.

```mermaid
flowchart TD
    T["In-memory parser test"] --> J["Packaged JAR check"]
    J --> E["External file check"]
    E --> M["Missing file check"]
```

1. Start with **In-memory parser test** to isolate decoding, validation, and lookup from packaging and deployment.
2. Move to **Packaged JAR check** to verify that the exact shipped artifact contains the default and can read it as a stream.
3. Follow with **External file check** to show that an explicit `file:` override changes the result without a rebuild.
4. Finish with **Missing file check** to prove that a configured but unreadable replacement fails startup instead of producing an empty catalog or silently falling back.

`ByteArrayResource` supplies a resource backed by a byte array. Use it in `ShippingCatalogTest.java` to verify the parser without creating a test file or starting Spring. The tests call the same parser used by both deployment modes.

```java
package com.example.shipping;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

import org.junit.jupiter.api.Test;
import org.springframework.core.io.ByteArrayResource;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ShippingCatalogTest {

    @Test
    void readsKnownZoneAndDistinguishesUnknownZone() throws IOException {
        ShippingCatalog catalog = ShippingCatalog.load(bytes("LOCAL=450\nREGIONAL=850\n"));

        assertEquals(450, catalog.feeFor("LOCAL").orElseThrow());
        assertTrue(catalog.feeFor("UNLISTED").isEmpty());
    }

    @Test
    void rejectsDuplicateZones() {
        IOException failure = assertThrows(IOException.class,
                () -> ShippingCatalog.load(bytes("LOCAL=450\nLOCAL=475\n")));

        assertTrue(failure.getMessage().contains("line 2: duplicate zone LOCAL"));
    }

    private static ByteArrayResource bytes(String content) {
        return new ByteArrayResource(content.getBytes(StandardCharsets.UTF_8), "test catalog");
    }
}
```

For the deployment checks, use a Java 25, Spring Boot 4.2.0 Maven project with `spring-boot-starter-webmvc`, `spring-boot-starter-test` in test scope, and the Spring Boot Maven plugin configured to repackage the JAR. These commands assume the Maven wrapper is present and the artifact is named `shipping-service-0.0.1-SNAPSHOT.jar`.

```bash
./mvnw package
jar tf target/shipping-service-0.0.1-SNAPSHOT.jar \
  | grep -Fx 'BOOT-INF/classes/shipping/fees.txt'
java -jar target/shipping-service-0.0.1-SNAPSHOT.jar
```

From another terminal, request a local quote. With the bundled default and the default HTTP port, the body is `450`. The archive listing checks that the entry exists; the request checks that the running application can read and use it.

```bash
curl -fsS http://localhost:8080/shipping/fee/LOCAL
```

Stop the application and launch the same artifact with an external catalog. In this shell example, `mktemp -d` supplies an absolute temporary directory. The command-line setting overrides `application.yml`; no code, parser, or JAR changes. The same request now returns `475`.

```bash
catalog_dir="$(mktemp -d)"
printf 'LOCAL=475\nREGIONAL=850\nREMOTE=1400\n' > "$catalog_dir/fees.txt"

java -jar target/shipping-service-0.0.1-SNAPSHOT.jar \
  --shipping.catalog.location="file:$catalog_dir/fees.txt"
```

Stop that instance. From the same shell, point the app at a file that does not exist in the temporary directory. Startup should fail. The override is a replacement, not a fallback chain: if operations selects a catalog, the service must either use it or report that it cannot.

```bash
java -jar target/shipping-service-0.0.1-SNAPSHOT.jar \
  --shipping.catalog.location="file:$catalog_dir/missing.txt"
```

**Key points**
- Test parser behavior with bytes in memory and test resource packaging with the actual executable JAR.
- Verify that an external location changes the result without a rebuild and that a bad override fails startup.
- Keep the responsibilities separate: configuration selects the source, startup validates it, and requests consume the result.
