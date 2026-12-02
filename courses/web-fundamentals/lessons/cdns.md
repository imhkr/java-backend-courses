# CDNs

At 10:00 a.m., a Java storefront publishes a new product page. Every browser asks the same application in Virginia for the same 400 KiB product image. A shopper in Mumbai waits for a long network trip, and the application sends another copy of bytes it has already sent thousands of times.

The team puts a content delivery network, or CDN, in front of the storefront. The Java application is now the *origin*: the service the CDN contacts when it needs the original response. A CDN server that handles a viewer request is called an *edge*. On the first request at one edge, the CDN still has to fetch the image. Later requests handled by that cache can reuse its copy without contacting Virginia.

Then a new release replaces the image at the same URL. Some shoppers still see yesterday’s picture because the CDN is allowed to serve the copy it stored earlier. The team changes its release process: a change to the image bytes produces a new URL, and the page points to that URL only after the image is available.

The storefront gets faster without asking the CDN to guess what changed or which shoppers can share a response. Public images can be reused across shoppers; an order receipt still goes to the Java application for an authorization check on every request.

**A content delivery network (CDN) is a distributed set of servers that handles requests on behalf of an origin and can reuse eligible responses closer to the people requesting them.**

## Decide What Can Be Shared

The first question is not “How long should we cache this?” It is “Could two unrelated shoppers safely receive exactly the same response?” An image referenced by `/assets/boot-a81f3c92.webp` can pass that test. An order receipt cannot, even if every shopper reaches it through the same URL.

An edge cache stores a response under a *cache key*: the identity it uses to decide whether a stored response matches a new request. A route policy tells the CDN which requests can use that cache, what goes into the key, and how it should interpret the origin’s caching instructions. A route configured to *bypass* the cache neither looks up nor stores a response there.

A stored response is *fresh* while its current age is less than its freshness lifetime. Reusing a matching fresh response without forwarding the request is a *fresh hit*. Freshness alone does not permit reuse: for example, an unqualified `Cache-Control: no-cache` requires validation. A stale response may be served when the applicable policy allows it, or it may be revalidated. A lookup that finds no matching stored response is a *miss*.

```mermaid
flowchart TD
    A["Ordinary viewer GET"] --> B{"Cacheable asset route?"}
    B -->|"No"| C["Forward toward origin"]
    B -->|"Yes"| D["Look up cache key"]
    D --> E{"Can reuse stored response now?"}
    E -->|"Yes"| F["Serve from edge"]
    E -->|"No"| G["Fetch or revalidate upstream"]
```
1. **Ordinary viewer GET** arrives at the CDN. The viewer is the browser or other client making the request.
2. **Cacheable asset route?** checks which policy applies. The **No** branch, **Forward toward origin**, bypasses the shared cache.
3. The **Yes** branch goes to **Look up cache key**. The CDN derives the key and uses it to find a candidate response.
4. **Can reuse stored response now?** checks whether the candidate matches and can be served without forwarding. The **Yes** branch, **Serve from edge**, answers from the stored response.
5. The **No** branch, **Fetch or revalidate upstream**, obtains a response from another cache or the origin. If the edge has a suitable stored copy and a validator, it can make a conditional request instead of fetching the full body.

For the storefront, start with three policies. Cache `/assets/` for a long time because those URLs change with their contents. Forward `/` without shared caching so newly loaded pages can point to the latest asset URLs. Bypass caching for `/api/`, where a response may depend on the caller. Expand that policy only when you can name the requests that should share a response.

A CDN is most useful when many requests reuse the same bytes. A globally distributed audience can benefit even for small objects if origin round trips are expensive. A low-traffic internal app that returns a different response to every request may gain little from caching. You still pay for another component to configure, monitor, and troubleshoot.

**Key points**
- Decide who may share a response before deciding how long to store it.
- A cache key identifies the response to reuse; a route policy decides whether reuse is allowed.
- A fresh hit avoids an origin request; bypass skips the shared cache entirely.

## Give Spring Boot a Clear Cache Contract

The origin and CDN must agree about what can be reused. The origin expresses its intent in the HTTP `Cache-Control` response header. The CDN route policy must honor that intent. If you configure the CDN to cache every response for at least 60 seconds regardless of the header, the application header is no longer a reliable safeguard.

### Publish Assets at New URLs

The wrong approach is to set a long freshness lifetime on a URL whose contents change with each deployment. This configuration tells caches that a response such as `/assets/boot.webp` can stay fresh for a year:

```yaml
spring:
  web:
    resources:
      cache:
        cachecontrol:
          cache-public: true
          max-age: 365d # Wrong for /assets/boot.webp if deployments overwrite it.
```

`public` explicitly permits shared caching, and `max-age` sets a freshness lifetime in seconds once the configuration is translated into an HTTP header. A cache does not contact the origin just because a new version was deployed. Shortening `max-age` in the next deployment does not help a cache that is still serving the old response and has no reason to fetch the new header.

Instead, put a fingerprint derived from the image bytes in the filename. In this example, `a81f3c92` is illustrative; the build computes the real value before placing the file in `src/main/resources/static/assets/`. Use a digest with enough characters for your asset inventory, and never publish different bytes under an existing asset URL.

Here is the complete Spring MVC configuration for the asset route. It assumes the project has `spring-boot-starter-webmvc` and already has a Spring Boot application that scans `com.example.storefront`.

```java
package com.example.storefront;

import java.time.Duration;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.CacheControl;
import org.springframework.web.servlet.config.annotation.ResourceHandlerRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration(proxyBeanMethods = false)
public class AssetWebConfig implements WebMvcConfigurer {

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        registry.addResourceHandler("/assets/**")
                .addResourceLocations("classpath:/static/assets/")
                .setCacheControl(CacheControl.maxAge(Duration.ofDays(365))
                        .cachePublic()
                        .immutable()); // Only publish byte-versioned files here.
    }
}
```

For a successful asset response, these directives allow shared caching for 31,536,000 seconds and mark the response `immutable`. That last directive tells a cache that supports it that the representation will not change while it is fresh; it is not a promise that the cache will retain a copy for a year. The response can be evicted much sooner.

The handler applies the policy to the whole `/assets/**` route. It does not inspect the filename to prove it contains a digest. Make the asset pipeline enforce the naming rule, and keep mutable files, such as a manifest that always describes the current release, out of that directory. Remove the broad `application.yml` rule from the wrong example rather than deploying both configurations.

```mermaid
flowchart LR
    A["Build computes fingerprint"] --> B["Publish new asset"]
    B --> C["Verify asset is reachable"]
    C --> D["Publish HTML reference"]
    D --> E["Browser requests new URL"]
    E --> F["Edge uses a new cache key"]
```
1. **Build computes fingerprint** derives a version identifier from the file bytes. **Publish new asset** makes the resulting filename available from the origin without overwriting the old one.
2. **Verify asset is reachable** checks the new URL via the same public hostname shoppers use. **Publish HTML reference** exposes that URL only after the file can be fetched.
3. **Browser requests new URL** happens when a shopper loads the new page. **Edge uses a new cache key** because the path changed, so a copy stored for the old path cannot satisfy the request.

If the same Java deployment serves the page and the image, “publish the asset first” still matters. During a rolling deployment, one replica may serve new HTML while another replica receives the new asset request. Either put assets in a location shared by both releases or stage the rollout so all eligible replicas can serve both asset versions before any replica links to the new one. Keep the old files available long enough for older pages, open tabs, and rollbacks.

### Keep Personalized Responses Out of the Cache

Configure the CDN to bypass `/api/` before forwarding it. At the application, also send `Cache-Control: no-store` on sensitive responses. That directive tells HTTP caches not to store the response. Neither that header nor the CDN policy authenticates anyone. The application must still check that the caller may access the receipt.

This example isolates the header behavior with sample text and an empty `404`; it does not implement a receipt lookup or return real order data.

```java
package com.example.storefront;

import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ReceiptExampleController {

    @GetMapping(
            path = "/api/orders/{orderId}/receipt",
            produces = MediaType.TEXT_PLAIN_VALUE)
    public ResponseEntity<String> receipt(@PathVariable("orderId") long orderId) {
        if (orderId != 42L) {
            return ResponseEntity.notFound()
                    .cacheControl(CacheControl.noStore())
                    .build();
        }

        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore()) // Never store this response.
                .body("Sample receipt for order 42");
    }
}
```

Do not substitute `no-cache` for `no-store`. Despite its name, `no-cache` allows storage but requires validation before reuse. That can be useful for public HTML that must be checked for updates. It is not the policy you want for a receipt that should not be stored at all. In production, the CDN bypass also covers responses produced before the controller runs, such as an authentication failure.

**Key points**
- Change the asset URL when the bytes change; do not overwrite an immutable asset.
- Make both asset versions reachable during a rolling deployment.
- Pair `no-store` on sensitive responses with CDN bypass and application authorization.

## Under the Hood

Follow a shopper’s request for `/assets/boot-a81f3c92.webp`. Two configurations are already in place before the request arrives. The CDN has a hostname, a certificate, an origin address, and route policies. At application startup, Spring MVC calls `AssetWebConfig.addResourceHandlers` with its `ResourceHandlerRegistry` to configure the URL pattern, resource location, and response caching directives. No image is transferred merely because either side was configured.

```mermaid
sequenceDiagram
    participant B as Browser
    participant D as DNS
    participant E as Edge
    participant O as Origin
    B->>D: Resolve shop hostname
    D-->>B: Return CDN address
    B->>E: Connect and negotiate TLS
    B->>E: GET versioned asset
    E->>E: Build key and find no entry
    E->>O: GET asset from origin
    O-->>E: 200 with headers and bytes
    E->>E: Store eligible response
    E-->>B: Return asset response
    B->>E: Later GET for same key
    E->>E: Find fresh entry
    E-->>B: Return stored response
```
1. **Browser** asks **DNS** to resolve the shop hostname. **DNS** returns an address that directs traffic to the CDN rather than to the Java application.
2. **Browser** connects to **Edge** and negotiates TLS, which encrypts the connection and lets the browser verify the shop hostname. It then sends the `GET` for the versioned asset.
3. **Edge** builds the cache key and finds no entry for this example. It sends a `GET` to **Origin** because it has no response it can reuse.
4. **Origin** sends `200` with the asset bytes and response headers. **Edge** stores the response because it meets the route’s caching rules and returns the asset to **Browser**.
5. On a later request that reaches **Edge** under the same key, **Edge** finds a fresh entry and returns it to **Browser** without contacting **Origin**. The later request could come from a new browser; the first browser might already have a local copy.

### From the Hostname to the Cache Key

DNS, the system that resolves hostnames to addresses, does not choose a cache key or inspect a URL path. The CDN chooses how to direct the connection to an edge location; a browser is not guaranteed to reach the geographically closest server. Network routing and provider policy affect where the connection lands. The location matters because a response stored at one location need not already be present at another.

The browser’s encrypted connection ends at the edge in this setup. The edge can therefore read the HTTP request and apply the route policy. If the edge contacts the origin over HTTPS, that is a separate encrypted connection. It can often reuse an existing origin connection; it does not need to open a new connection for every miss. Configure HTTPS and certificate verification on that origin connection as well as on the public hostname.

For an eligible request, the edge derives the key from the parts of the request selected by the policy. Think of the cache as an index from keys to stored response metadata and a body. The metadata includes information needed to judge freshness and, when present, a validator that can be sent in a conditional request to check whether the stored response is still usable. The provider chooses how the index and bytes are stored; you should not assume every edge process has a private copy in memory or that all locations consult a single global cache.

The core rule is that any forwarded request input that changes a cacheable response must be accounted for. If `?width=640` selects different image bytes from `?width=1280`, dropping `width` from the key mixes two responses. If the application ignores `utm_source`, including it splits identical responses into separate entries. For byte-versioned assets that never use query parameters, the simplest contract is to omit them from both the key and the forwarded asset request.

### What Spring MVC Does on an Origin Request

When an asset request reaches the origin, the embedded servlet container accepts it. Spring MVC’s `DispatcherServlet` uses its handler mappings to find the `ResourceHttpRequestHandler` configured for `/assets/**`. The handler resolves the file under `classpath:/static/assets/`. For an ordinary successful `GET`, it prepares the response and writes the resource bytes. A conditional `GET` can instead return `304 Not Modified` without a body. The receipt controller does not take part in this path; the asset uses a resource handler, not a controller method.

The origin request uses application-side request-processing capacity. Whether that work runs on a platform thread or a virtual thread depends on the server configuration. A fresh edge hit does not reach the servlet container, so it consumes neither kind of application thread. If the asset was packaged with the Java application as shown, the origin still needs enough capacity to serve bursts of misses.

### What Happens When the Copy Expires

A CDN can *revalidate* a stale entry: it asks the origin whether a stored response still represents the current version. One validator is `Last-Modified`, a timestamp the origin can send with the response. If the cache stored it, it can issue a conditional request with `If-Modified-Since`. When the origin determines that the resource has not changed, it can reply `304 Not Modified`, with no body. The CDN updates the stored metadata and can reuse the bytes it already has. If the modification time is later than the `If-Modified-Since` value and the asset is available, the origin can send a new `200` with a body. HTTP dates have one-second granularity, so `Last-Modified` can miss changes within the same second. If there is no validator, the CDN may have to fetch the body even when the bytes have not changed.

A `304` saves the origin-to-edge body transfer, not the origin round trip. If the browser made an ordinary `GET` and needs the bytes, the CDN can return a `200` with its stored body after receiving the origin’s `304`. The status code observed by the browser therefore does not tell you, by itself, what happened between the edge and the origin.

### See It Yourself

Set a breakpoint in `AssetWebConfig.addResourceHandlers` and another in `ResourceHttpRequestHandler.handleRequest`. Start the app and configure a test CDN route to reach it. The configuration breakpoint runs at startup. The request breakpoint runs when the CDN sends an asset request to the origin. It does not run on an edge hit.

Use two ordinary `GET` requests, not a browser refresh that may ask caches to revalidate. Replace the hostname and filename with ones deployed in your test environment.

```bash
asset_url='https://shop.example.com/assets/boot-a81f3c92.webp'

# GET the body, discard it locally, and print the response headers.
curl -fsS -D - -o /dev/null "$asset_url"
curl -fsS -D - -o /dev/null "$asset_url"
```

Compare `Cache-Control`, `Age` if present, and any cache-status header your CDN documents. `Age` is an estimate of how old the response is, not the time the request took; a value of zero does not prove a miss. Correlate the two requests with CDN and origin access logs. If both requests hit the same populated cache, an edge hit should have no corresponding asset request in the origin log. Use the logs rather than expecting exactly one origin request from two calls: a previously populated cache or different edge locations change what you observe.

**Key points**
- Startup registers routes and policies; requests populate cache entries.
- A fresh edge hit does not run Spring MVC or occupy an application request thread.
- Revalidation can avoid retransmitting the body, but it still needs an origin round trip.

## Plan for Production Misses

A quiet cache can become a busy origin very quickly. Suppose a region has been serving a popular image from cache when that entry expires. Hundreds of requests arrive while the first fetch is still running. Without coordination, they can all ask the origin for the same bytes. Slow origin responses increase the time during which more requests can pile up.

*Request coalescing* is when the CDN lets one in-flight fetch satisfy multiple requests for the same key. A *shield* is an intermediate cache that can let several edge locations share cached responses before going to the origin. Both can reduce duplicate fetches, but verify what your provider actually does and where the feature applies. A shield can add a network hop on a miss, and neither feature merges requests that have different keys.

```mermaid
flowchart TD
    A["Requests for one asset"] --> B{"Can serve from cache now?"}
    B -->|"Yes"| C["Serve from cache"]
    B -->|"No"| D{"Same-key fetch or revalidation in flight?"}
    D -->|"Yes"| E["Wait for shared result"]
    D -->|"No"| F["Fetch or revalidate upstream"]
    F --> G{"Can the result satisfy this request?"}
    E --> G
    G -->|"Yes"| H["Send viewer response"]
    G -->|"No"| I["Handle separately or apply failure policy"]
```
1. **Requests for one asset** arrive close together and use the same cache key. The cache first checks whether it can answer immediately.
2. The **Yes** branch goes to **Serve from cache**, without starting or waiting for an upstream request.
3. If the cache cannot answer immediately, coalescing lets eligible requests **Wait for shared result**. If no operation is in flight, the cache starts a fetch or revalidation against its upstream, which can be a shield or the origin.
4. The cache uses the result only for requests it can satisfy. A `304` can let it serve the stored body; a response that cannot be shared may require separate requests for the waiting callers. On failure, the cache follows the route’s error policy, which may allow serving a stale copy.

### Test the Cache Key, Not Just the Hit Rate

The wrong configuration forwards a selector such as `width` to the origin but excludes it from the key. The first visitor to populate the cache can then determine which image everyone else receives. The reverse problem is caching a separate copy for every irrelevant query parameter. That lowers the hit rate and sends otherwise avoidable traffic to the origin.

For an image service that actually resizes images, include `width` in both the key and the forwarded request, and accept only a bounded set of supported values. For the packaged WebP in this lesson, do neither: the URL already identifies the bytes. If you later add a header that selects a response representation, check how the CDN handles `Vary`, the HTTP response header that names request headers relevant to choosing a stored response. An origin `Vary` header is not a substitute for verifying your provider’s policy.

After moving an asset to its immutable URL, compare the actual bodies returned for two requests whose query parameters should be irrelevant. This tests response equivalence; inspect cache logs separately to confirm the requests also share one key.

```bash
asset_url='https://shop.example.com/assets/boot-a81f3c92.webp'
scratch_dir="$(mktemp -d)"
trap 'rm -rf "$scratch_dir"' EXIT

curl -fsS "${asset_url}?utm_source=mail" -o "$scratch_dir/mail.webp"
curl -fsS "${asset_url}?utm_source=search" -o "$scratch_dir/search.webp"
cmp "$scratch_dir/mail.webp" "$scratch_dir/search.webp"
```

### Limit the Impact of a Cold Cache

A *purge* tells the CDN to stop using stored entries matching a target. Use a targeted purge to recover from a bad publication, not as the normal way to release images. A broad purge replaces many hits with misses at once. It also cannot take back a response already stored in a shopper’s browser. Set a separate policy for error responses: a cached `404` from before the asset was published can make a rollout appear broken after the file is available.

For an eligible public route, you can choose to serve a stale copy for a bounded interval during an origin failure if the provider honors that policy. An older product image may be an acceptable fallback. An older price, stock count, or withdrawal notice may not be. Decide for each route whether stale content is safer than an error; do not apply the asset decision to the entire storefront.

Monitor cache outcomes by route and pair them with origin request volume, origin errors, and viewer latency. A high overall hit rate can hide that `/api/` is slow because images account for most requests. Check what happens after a deploy, after a purge, and when the origin slows down. Those are the periods when capacity for misses matters most.

**Key points**
- Coalescing can reduce duplicate origin work only for requests sharing a key.
- Test both response correctness and reuse; a high hit rate can hide the wrong response.
- Plan origin capacity for cold locations, deployments, and invalidations.

## What a CDN Is NOT

```mermaid
flowchart LR
    A["CDN route policy"] -->|"Can serve a hit"| B["Origin capacity still needed"]
    A -->|"Can forward a request"| C["Application checks access"]
    A -->|"Can store a response"| D["Old copies need a plan"]
```
1. **CDN route policy** determines how a matching request is handled. **Can serve a hit** describes a request that avoids the application; **Origin capacity still needed** reminds you that misses and bypassed requests must still be served.
2. **Can forward a request** describes traffic that reaches the origin. **Application checks access** is the authorization decision the CDN’s forwarding does not make for your receipt endpoint.
3. **Can store a response** means a copy may outlive an origin deployment. **Old copies need a plan** means using a new URL for new bytes and keeping old URLs usable for callers that still need them.

### Not a Replacement for Origin Capacity

A load balancer distributes requests among backend instances. An edge cache can avoid sending some requests to those instances at all. They solve different problems. If a cold-cache event would overwhelm the application, a warm-cache benchmark has not shown that the system can handle production traffic.

### Not an Authorization Check

A cache key determines which stored response matches a request; it does not decide whether a caller may see the data. Adding a session cookie to the key is not a substitute for verifying receipt ownership. A hit can skip the application check, including a check that would deny access after a session was revoked. For this storefront, bypass the cache for receipts and check access at the origin.

### Not an Instant Rollout Switch

Deploying an origin does not rewrite responses already stored at edges or in browsers. A CDN purge does not clear browser caches, either. Normal releases should publish new asset URLs. If the new page must become visible quickly, manage the page’s own caching policy separately; changing the image filename cannot update HTML that a browser has already stored.

**Key points**
- Load balancing distributes origin work; caching can remove some of that work.
- Authorization is a separate decision from cache lookup.
- A deploy or purge does not revoke every copy already stored.

## Putting It All Together

Give the storefront an explicit release contract: mutable HTML points to immutable images, `/assets/` is the only shared cache route to start with, and `/api/` always bypasses it. That small policy is easy to audit. A policy that caches everything except a growing list of exceptions is not.

```mermaid
flowchart TD
    A["Stage assets for both releases"] --> B["Check both versions at every eligible origin"]
    B --> C["Check new URL through CDN"]
    C --> D{"Origin and CDN checks pass?"}
    D -->|"No"| E["Keep current HTML live"]
    D -->|"Yes"| F["Publish new HTML"]
    F --> G["Check asset and receipt routes"]
    G --> H["Keep old assets for rollback"]
```
1. **Stage assets for both releases** makes the old and new filenames available during the transition. Verify that every eligible origin can serve both versions, then check the new URL through the public CDN hostname.
2. **Origin and CDN checks pass?** gates publication on both checks. If either fails, **Keep current HTML live** and fix the problem before trying again.
3. The **Yes** branch, **Publish new HTML**, exposes the new URL to shoppers. **Check asset and receipt routes** confirms that public bytes can be reused and private requests still reach the application.
4. **Keep old assets for rollback** preserves the previous page’s references so you can restore that page without first restoring its images.

Before rollout, verify the new URL returns the expected bytes and freshness directives, then repeat the request and confirm reuse from CDN and origin logs. Check a missing asset, too: make sure your route does not accidentally give a `404` the same lifetime as a successful image. If you roll assets out across several replicas, confirm that every eligible origin can serve the new file; a successful edge response alone does not prove that.

Test the private path with two separate test users. One should be able to fetch their own receipt; the other should be denied access to that same URL. Check that the request reaches the origin in both cases and that the allowed response contains `Cache-Control: no-store`. This verifies the boundary that matters: warming the CDN as one user must not change what another user can see.

Finally, rehearse a miss burst and a rollback in a test environment. Watch whether duplicate fetches are grouped, whether the origin can still serve private requests, and whether the old HTML can load without restoring files. The successful rollout is not just the one with fast image hits. It is the one that stays correct when the edge has no copy, when the app is slow, and when you need to go back.

**Key points**
- Publish and verify new assets before releasing HTML that references them.
- Check both the public reuse path and the private authorization path.
- Keep old assets available and verify the origin can handle misses.
