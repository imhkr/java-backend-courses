# HTTP Caching

At 9:00, a customer opens the catalog for Store 42. The browser downloads the prices, displays them, and throws away the response when the customer leaves. At 9:00:10, the customer comes back. The browser downloads the same prices again, and the Java service does the same work.

You add a server-side cache for the catalog data. The second request gets cheaper for the service, but the customer still waits for a network round trip and downloads the same bytes. You have made the trip cheaper without giving the browser permission to skip it.

Now you send the catalog with a header that allows reuse for 30 seconds. A normal second visit within that window can use the saved response. After the window expires, the browser can ask whether its copy still matches instead of requesting a full download unconditionally.

That bargain works for public prices, where a short delay is acceptable. It does not work for a receipt that contains a customer's address. Before choosing a cache header, decide who may reuse the response and how long they may rely on it.

**HTTP caching is the reuse of a previously stored HTTP response under rules that determine which requests it can satisfy, how long it can be reused without checking, and how to check whether it is still valid.**

## Start With the Reuse Decision

A *representation* is the form of a resource selected for a request. Store 42's catalog is the resource; its English JSON response is one representation. If the same URL can return French JSON, that is another representation. A cache must find a suitable stored response before deciding whether it can reuse it.

A *private cache* serves one user, such as a browser's HTTP cache. A *shared cache* can serve several users. The *origin* is the server responsible for answering requests about the resource. For this lesson, the catalog's contract is simple: any customer can see the same prices, and caches may reuse a response without checking for 30 seconds.

```mermaid
flowchart TD
    A["Catalog request"] --> B["Matching stored response?"]
    B -->|No| C["Fetch from origin"]
    B -->|Yes| D["Reusable without validation?"]
    D -->|Yes| E["Reuse stored response"]
    D -->|No| V["Usable validator?"]
    V -->|No| C
    V -->|Yes| F["Ask origin to validate"]
    F -->|304| G["Update metadata and reuse body"]
    F -->|200| H["Use new response"]
```

1. **Catalog request** asks for Store 42's catalog. The cache checks **Matching stored response?** using the request method and target URI, plus any request fields the stored response says matter.
2. With no match, **Fetch from origin** obtains a response. The cache can store it only if the response and the applicable caching rules allow storage.
3. With a match, **Reusable without validation?** checks freshness and whether the request and response permit unchecked reuse. A fresh response can still require validation, and a stale response can be reused without validation only when the caching rules allow it. If unchecked reuse is allowed, **Reuse stored response** serves the request without contacting the origin.
4. Otherwise, **Usable validator?** determines the next step. A *validator* is a value that lets the origin check whether the stored representation still matches. If there is one, **Ask origin to validate** sends it. Without one, **Fetch from origin** obtains a new response instead.
5. A `304 Not Modified` leads to **Update metadata and reuse body**. The cache refreshes the applicable headers but keeps the stored body. A `200 OK` leads to **Use new response**, which supplies a body and can replace the old entry if storage is allowed. The diagram shows successful checks; the origin can also return an error.

`Cache-Control` carries the policy. `public, max-age=30` permits shared caching and gives the response a freshness lifetime of 30 seconds. *Freshness* compares the response's current age with that lifetime. It is not 30 seconds from each cache hit: a response passed from a shared cache to a browser can already be 20 seconds old. Each hit does not reset the clock.

`no-cache` allows storage but requires successful validation before reuse. Use it when the body is worth keeping but the caller must check for changes every time. `no-store` tells caches not to store the response. `private` allows a private cache to store an otherwise cacheable response but forbids storage by a shared cache. These directives solve different problems: audience, checking, and storage.

`Vary` identifies request fields that affected representation selection. If the catalog uses `Accept-Language` to choose English or French, `Vary: Accept-Language` tells a cache not to reuse the stored response without validation when the new request's `Accept-Language` does not match the original request's. It does not set a freshness lifetime. In the example below, the endpoint serves one representation and does not select a language.

**Key points**
- Match the representation before checking freshness.
- Freshness limits unchecked reuse; validation checks a saved copy.
- `private` limits who may store; `no-store` forbids storage.

## Give the Catalog a Cache Policy

The catalog uses an *entity tag*, or `ETag`, as its validator. An entity tag is an opaque, quoted value supplied by the origin. Clients do not need to know how it was made. When checking a saved response, a client sends the tag in `If-None-Match`. For a `GET`, a match means the server can answer `304` rather than send the same body again.

This example uses a *weak* entity tag, marked by `W/`. It promises equivalent content for this use, not identical bytes. The tag has two parts: a catalog revision and a representation revision. The catalog revision changes with the published data. The representation revision changes when a deployment changes what the endpoint says, even if the underlying data has not changed.

```mermaid
flowchart LR
    A["Catalog snapshot"] --> B["Published revision"]
    A --> C["Catalog body"]
    B --> D["Weak entity tag"]
    E["Representation revision"] --> D
    D --> F["Catalog response"]
    C -->|200 only| F
    G["Cache policy"] --> F
```

1. **Catalog snapshot** is one published view of Store 42. It holds both the **Published revision** and the **Catalog body** so the validator and the data describe the same view.
2. **Published revision** and **Representation revision** produce the **Weak entity tag**. A change in either part makes a client with the old tag fetch the current representation.
3. **Catalog response** brings together the **Weak entity tag**, the **Catalog body**, and the **Cache policy**. On a matching conditional request, the response keeps the validator and policy but omits the body.

Use the `spring-boot-starter-webmvc` dependency for the application. The main class and controller belong in separate files named for their public classes.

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

Keep the sample data small enough that you can see what the revision describes. A *snapshot* is a consistent view of the data at one point in time. This sample holds a single immutable snapshot in memory. A real publisher has to make the revision and the corresponding body visible together.

```java
package com.example.catalog;

import java.util.List;

import org.springframework.stereotype.Service;

@Service
public class CatalogService {

    private final Snapshot published = new Snapshot(
            17,
            new Catalog(42, List.of(
                    new Item("mug", 1299),
                    new Item("notebook", 899))));

    public Snapshot store42() {
        return published;
    }

    public record Snapshot(long revision, Catalog catalog) {
    }

    public record Catalog(long storeId, List<Item> items) {
    }

    public record Item(String sku, int priceCents) {
    }
}
```

Set the response headers before checking the conditional request. That way, the cache policy is present on the `304` path as well as on the `200` path. Let Spring evaluate the headers rather than comparing two strings yourself: `If-None-Match` can contain several tags or the wildcard `*`.

```java
package com.example.catalog;

import java.time.Duration;

import jakarta.servlet.http.HttpServletResponse;

import org.springframework.http.CacheControl;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.WebRequest;

@RestController
public class CatalogController {

    private static final String REPRESENTATION_REVISION = "catalog-json-v1";
    private static final String CACHE_POLICY = CacheControl
            .maxAge(Duration.ofSeconds(30))
            .cachePublic()
            .getHeaderValue();

    private final CatalogService catalogs;

    public CatalogController(CatalogService catalogs) {
        this.catalogs = catalogs;
    }

    @GetMapping(path = "/stores/42/catalog",
            produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<CatalogService.Catalog> catalog(
            WebRequest request, HttpServletResponse response) {
        CatalogService.Snapshot snapshot = catalogs.store42();
        String etag = "W/\"" + REPRESENTATION_REVISION
                + "-" + snapshot.revision() + "\"";

        response.setHeader(HttpHeaders.CACHE_CONTROL, CACHE_POLICY);
        if (request.checkNotModified(etag)) {
            return null; // Spring has handled the conditional response.
        }

        return ResponseEntity.ok().eTag(etag).body(snapshot.catalog());
    }
}
```

For a matching conditional `GET`, `checkNotModified` records the not-modified state and sets status `304`. When the controller returns `null`, Spring MVC skips return-value processing. Resolving the `HttpServletResponse` argument also marks the request as handled in MVC, so a bare `return null` can leave the response bodyless, but it does not validate the tag or set status `304`.

Notice what this version saves. It selects the snapshot before checking the tag, so it avoids serializing and sending the body on a match but does not avoid selecting the snapshot. If the real service builds the entire catalog before it can discover the revision, conditional requests still pay that cost. Only split revision lookup from body loading when you can fetch the exact revision you checked, even if a new revision is published between the two operations.

**Key points**
- Set cache headers on both the full and the conditional response paths.
- Derive the validator from the same published view as the response body.
- Include changes to the representation, not only changes to the data, in the validator.

## Under the Hood

The application prepares the route once. At startup, Spring MVC's `RequestMappingHandlerMapping` detects the method annotated with `@GetMapping` and registers its mapping to a `HandlerMethod`, which identifies the controller and method to invoke. `RequestMappingHandlerAdapter` prepares the machinery for resolving method arguments and handling return values. The application starts with a route mapping and a catalog snapshot, not a collection of HTTP responses waiting to be served.

At runtime, the first request reaches an embedded Tomcat request-processing thread. `DispatcherServlet` looks up the matching handler and delegates invocation to the adapter. `ServletInvocableHandlerMethod` runs the controller after Spring supplies the servlet response and a `ServletWebRequest`, which adapts the servlet request and response to the `WebRequest` interface.

The sequence below follows a stale cache entry through a successful conditional `GET`. The earlier `200` has already supplied a body, a tag, and a freshness lifetime.

```mermaid
sequenceDiagram
    participant C as Cache
    participant M as Spring MVC
    participant H as Controller
    participant W as ServletWebRequest
    C->>M: GET with If-None-Match
    M->>H: Invoke catalog
    H->>W: Check current tag
    W->>W: Match tag and set 304
    W-->>H: Return true
    H-->>M: Return null
    M-->>C: 304 with headers
    C->>C: Update entry and reuse body
```

1. **Cache** selects its saved catalog entry. It cannot use the entry without checking, so it sends `GET` with `If-None-Match` to **Spring MVC** instead of discarding the body.
2. **Spring MVC** routes the request and invokes `catalog` on **Controller**. This is a normal server request: it still consumes a request-processing thread.
3. **Controller** reads the published snapshot, sets `Cache-Control`, and passes the current tag to **ServletWebRequest** through `checkNotModified`.
4. **ServletWebRequest** evaluates the conditional header against the supplied tag. For `If-None-Match`, it uses weak comparison: the opaque tag values can match even when only one carries the weak marker. For this matching `GET`, it sets status `304` and supplies the current `ETag` header.
5. **ServletWebRequest** returns `true` to **Controller**. **Controller** returns `null` to **Spring MVC**, which detects the not-modified state and does not run a body-writing return value handler.
6. **Spring MVC** finishes the request, and the servlet container sends `304` with headers and no body to **Cache**.
7. **Cache** updates the applicable metadata on the matching stored response and reuses its body. A shared cache answering an unconditional client `GET` can therefore return a full `200` to that client even though the origin returned `304` to the cache.

On the first request, there is no conditional header to match. On a later request with an obsolete tag, the check does not match either. In both cases, the controller returns `ResponseEntity`. Spring MVC selects `HttpEntityMethodProcessor` to handle that return value. It applies the status and headers and uses an HTTP message converter for the JSON body. That is the work the `304` path skips.

The biggest saving occurs before the servlet pipeline. When a browser serves a request from a fresh entry without validation, the request does not reach Tomcat. A shared cache serving a fresh entry without validation similarly avoids the application, although the client still makes a network request to that cache. On the other hand, a `304` saves body work and transfer bytes but still pays for the network round trip, routing, and any application work needed to get the current tag.

The two sides also keep different data. The application keeps the published snapshot and the route registry. An HTTP cache records the response status, headers, body, information used for matching, and the timing data needed to calculate age. A cache receiving a response can use the origin's `Date` header, any upstream `Age` header, and timing it measures locally. `Age` is not a count of hits or a stopwatch that starts when the browser receives the body.

### See It Yourself

Run the application with `mvn spring-boot:run` in a Maven project containing the starter and classes above and configured with `org.springframework.boot:spring-boot-maven-plugin`. These commands send three requests directly to the origin. `curl` here does not maintain a browser-style HTTP response cache; the commands supply the conditional headers explicitly.

```bash
url=http://localhost:8080/stores/42/catalog

curl -si "$url"
curl -si -H 'If-None-Match: W/"catalog-json-v1-17"' "$url"
curl -si -H 'If-None-Match: W/"catalog-json-v1-16"' "$url"
```

The first request returns `200` with JSON and the revision-17 tag. The second returns `304` with no body. The third returns `200` with the current body because the revision-16 tag no longer matches. The order and capitalization of response headers are not part of the test.

Set a breakpoint on `request.checkNotModified(etag)` and step into `ServletWebRequest.checkNotModified`. Compare the second and third requests. For the fresh-hit path, use a browser with caching enabled and issue the same normal `GET` twice within 30 seconds. Avoid a hard reload, which changes the request behavior. If the browser reuses its entry, the second request will not reach the controller breakpoint.

**Key points**
- MVC registers the handler at startup; a cache hit can avoid invoking it entirely.
- The origin answers a matching conditional `GET` with headers, not a body.
- In this validation flow, the conditional request still reaches the origin, but a matching `304` avoids JSON serialization and body transfer.

## Choose What Can Go Wrong

Start with the cost of showing an old answer. If revision 18 is published one second after a cache stores revision 17, that cache can still serve revision 17 while it is fresh. A client that must see the price it just changed cannot depend on `max-age=30` to give it that guarantee. Use a route or policy that checks before reuse, or show the result of the write itself while other readers continue to use the bounded-staleness route.

Then decide what to do after expiry when the origin is unavailable. *Stale* means the response is no longer fresh. If the contract forbids serving stale responses without successful validation, add `must-revalidate`. That narrows your failure behavior: a cache that cannot validate an expired response cannot fall back to that copy. Decide whether showing an error is better than showing an old price. `must-revalidate` does not require validation of an otherwise reusable fresh response. It can also permit shared-cache reuse of a response to a request that carried `Authorization`, so it is not a privacy directive.

```mermaid
flowchart TD
    A["Choose a response policy"] --> B["Storage acceptable?"]
    B -->|No| C["Use no-store"]
    B -->|Yes| D["Shared reuse acceptable?"]
    D -->|No| E["Restrict with private"]
    D -->|Yes| F["Allow shared reuse"]
    E --> G["Unchecked reuse acceptable?"]
    F --> G
    G -->|No| H["Require validation with no-cache"]
    G -->|Yes| I["Set a freshness lifetime"]
```

1. **Choose a response policy** starts with **Storage acceptable?**. If storing the body is unacceptable, **Use no-store** ends the decision. For a sensitive receipt, avoiding storage is more valuable than avoiding a later download.
2. If storage is acceptable, **Shared reuse acceptable?** asks whether the same bytes may be served to different users. If not, **Restrict with private**. If so, **Allow shared reuse** only when the response truly is safe for the intended audience.
3. Either storage audience leads to **Unchecked reuse acceptable?**. If a saved copy must be checked every time, **Require validation with no-cache**. Otherwise, **Set a freshness lifetime** based on how long a caller can act on the old answer.

### Do Not Share a Personalized Body

The following class is a compilable example of a policy to avoid. It constructs a receipt for one customer but grants caches permission to reuse that response for others. Access checks in the origin controller do not help on a fresh shared cache hit: the request may never reach the controller.

```java
package com.example.catalog;

import java.time.Duration;

import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;

public final class UnsafeReceiptResponses {

    public ResponseEntity<String> receipt(String shippingAddress) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.maxAge(Duration.ofMinutes(5))
                        .cachePublic()) // Wrong: the body belongs to one customer.
                .body("Ship to: " + shippingAddress);
    }
}
```

For this receipt, prohibit storage. The following response factory is used only after the application has checked access. It does not perform authorization and does not use caching as a substitute for it.

```java
package com.example.catalog;

import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;

public final class ReceiptResponses {

    public ResponseEntity<String> receipt(String shippingAddress) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore()) // Do not retain this body.
                .body("Ship to: " + shippingAddress);
    }
}
```

Do not assume that having a session cookie makes a response private. State the storage policy explicitly. If a shared cache already stored a mistakenly public receipt, fixing the response headers does not recall the old copy. The cache has to receive the new policy to apply it. Remove affected entries from caches you operate and handle the exposure as an incident.

### Budget for the Expiry Wave

A popular catalog can be quiet at the origin for 30 seconds, then send a wave of checks as many entries become stale. If every check reads a database row to learn the revision, the application still takes that database load even when every response is `304`. If every check first renders the full JSON, you also pay the rendering cost you intended to avoid.

Watch origin request rate, `304` counts, response bytes, and the cost of obtaining the validator. At a shared cache, a *hit ratio* is the share of requests served using its stored responses; check how your instrumentation counts revalidated entries. The origin's `304` count cannot tell you how many fresh hits bypassed it. If a shared cache can combine simultaneous checks for one entry, verify that behavior under load rather than assuming it will.

Also measure how many representations each URL creates. `Vary: Accept-Language` can split traffic across many raw header values even if the application supports only English and French. If the product can use separate `/en/` and `/fr/` URLs instead, language selection becomes explicit in the URI. Do not remove `Vary` while still serving different languages based on the header.

**Key points**
- Set freshness from the product's tolerance for old data.
- A fresh shared hit can bypass origin authorization entirely.
- Measure the cost of validator lookup and the traffic that arrives at expiry.

## What HTTP Caching Is NOT

```mermaid
flowchart LR
    A["HTTP caching"] -->|Stores| B["HTTP response"]
    C["Application data cache"] -->|Stores| D["Application value"]
    E["Compression"] -->|Changes| F["Transfer size"]
    G["Write to origin"] -->|Changes| H["Current resource state"]
```

1. **HTTP caching** stores an **HTTP response**, including its status, headers, and body if present, for reuse according to HTTP rules. An eligible request may avoid reaching the application.
2. An **Application data cache** stores an **Application value**, such as a loaded catalog object. It makes work inside the application cheaper when the request still reaches it.
3. **Compression** can reduce **Transfer size** by encoding the body. It does not decide whether an old response is suitable for reuse.
4. A **Write to origin** changes **Current resource state**. It does not tell every browser or shared cache holding an earlier response to discard it.

### Not a Server-Side Data Cache

A server can cache the loaded catalog object to avoid a database read. The client still opens or uses a connection and waits for the server to answer. Conversely, a fresh HTTP cache hit saves a request even if the origin has no data cache. Use both if you need to make cache misses cheaper as well as avoid requests on hits.

### Not Compression

A compressed `200` still transfers a body. A `304` contains no body; a fresh local hit needs no network exchange. The three savings are different. To allow safe cache reuse without validation when content coding depends on `Accept-Encoding`, send `Vary: Accept-Encoding` on the cacheable variants, including the uncompressed variant.

### Not a Global Invalidation Channel

*Invalidation* makes a stored response ineligible for reuse. Some HTTP writes cause invalidation in a cache that sees the write, but a publication to Store 42 does not broadcast to every cache that has ever served `/stores/42/catalog`. In particular, a write to an admin URL is not a reliable way to invalidate a different public URL everywhere.

If the application can publish a distinct URL for each immutable artifact, clients can keep old versions without confusing them for the new one. This helps for downloadable catalog exports. It does not remove the need for a policy on the stable endpoint that tells clients which version is current.

**Key points**
- Application caching reduces work inside a request; HTTP caching can remove the request.
- Compression reduces body bytes, not the number of requests.
- A new revision changes the answer on the next check; it does not force a check.

## Putting It All Together

For Store 42, the design settles on public JSON, 30 seconds of unchecked reuse, and a weak validator tied to the published content. A sensitive receipt has a different policy even though the same Java application serves it. Write down these contracts per endpoint, not as one default for the whole service.

```mermaid
flowchart TD
    A["First catalog GET"] -->|200| B["Store revision 17"]
    B -->|Fresh GET| C["Serve revision 17 locally"]
    B -->|Stale GET| D["Send revision 17 tag"]
    D -->|No change| E["304 and keep revision 17"]
    D -->|Revision 18 published| F["200 and store revision 18"]
```

1. **First catalog GET** reaches the origin and returns `200`. **Store revision 17** saves the body with its weak tag and cache policy.
2. A **Fresh GET** can **Serve revision 17 locally**. The origin does not participate, so revision 17 can still be shown even if the store has just published revision 18.
3. A **Stale GET** leads the cache to **Send revision 17 tag**. The request asks whether that copy still corresponds to the current representation.
4. With **No change**, **304 and keep revision 17** refreshes response metadata without sending JSON again.
5. With **Revision 18 published**, **200 and store revision 18** replaces the cached representation with the new body and validator.

Test each path independently. At the origin, assert status, `Cache-Control`, `ETag`, and whether a body exists for the unconditional, matching-tag, and nonmatching-tag requests. At the cache boundary, test that the normal repeat request within the allowed lifetime does not reach the origin. Test the receipt separately: its response must carry `no-store`, and authorization must still run whenever the application handles the request.

Finally, treat the freshness lifetime as a product setting with a production cost. If 30 seconds is too long for prices, shorten it and measure what arrives at the origin. If the origin is spending too much time checking tags, make the published revision cheaper to read without letting it disagree with the body. The right policy keeps the freshness promise without making every customer pay for work the system has already done.

**Key points**
- Test fresh reuse and conditional validation separately.
- Keep authorization, cache scope, and freshness explicit for each endpoint.
- Optimize the cost of a check without weakening the validator.
