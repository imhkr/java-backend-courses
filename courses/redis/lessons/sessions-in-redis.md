# Sessions in Redis

A customer at Harbor Shop adds a red mug to their cart. Their browser sends `POST /cart/items/42`, and instance A stores the item in a session: server-side state associated with that browser across requests. The browser receives a cookie, a small value it sends back on subsequent requests. The cookie identifies the session; it does not contain the cart.

The next request, `GET /cart`, goes to instance B. With the default session storage in the servlet container, the cart lives in instance A’s memory. Instance B receives the cookie but has no session for that identifier, so it returns an empty cart. Routing the browser back to A would help until A restarts or is removed.

Harbor Shop moves session storage to Redis, an in-memory data store that both instances can reach over the network. Instance A writes the cart under the session identifier. Instance B reads the same cart using the same cookie. Neither instance needs to own that browser’s session.

Now a deployment can replace A without losing the cart merely because A stopped. The trade-off is that Redis sits on the request path: if B cannot read an existing session, it cannot tell whether the cart is empty. That is a dependency failure, not a reason to invent a new cart.

**A Redis-backed HTTP session stores a browser’s server-side session state in Redis so that application instances can resolve the same session identifier across requests.**

## What Moves to Redis

The application still uses `jakarta.servlet.http.HttpSession`, the servlet interface for reading and writing named session attributes. Spring Session replaces the storage behind that interface. Add the Redis-backed session starter and let Spring Boot configure it; the controller does not need a Redis client.

Keep three things distinct. The **cookie** carries the identifier the browser presents. The **session record** holds attributes such as `cartItemIds` and metadata such as the last access time. The **session repository** is the server-side component that finds, saves, and deletes those records. In this lesson, the repository uses a Redis hash, a key whose value consists of named fields.

```mermaid
flowchart LR
    Browser["Browser"]
    A["Instance A"]
    B["Instance B"]
    Redis["Redis session record"]
    Browser -->|"POST cart item"| A
    A -->|"Save cart"| Redis
    A -->|"Return session cookie"| Browser
    Browser -->|"GET cart with cookie"| B
    B -->|"Read by session ID"| Redis
    Redis -->|"Return cart attributes"| B
```

1. **Browser** sends `POST cart item` to **Instance A**. The first request does not need a session cookie.
2. **Instance A** creates a session and uses `Save cart` to put its attributes in the **Redis session record**.
3. **Instance A** uses `Return session cookie` to tell **Browser** which session to present next. The cart stays on the server.
4. **Browser** sends `GET cart with cookie` to **Instance B**. The load balancer does not need to remember which instance handled the first request.
5. **Instance B** uses `Read by session ID` to look up the **Redis session record**.
6. **Redis session record** supplies the fields in `Return cart attributes`. **Instance B** uses them to build the response.

The server applies an **idle timeout**: the maximum time a session can go without being accessed before it expires. Redis also supports a **time to live**, or TTL, which tells Redis when a key should expire. The repository connects these two concepts by setting or refreshing the session key’s expiration as it saves the session. A cookie can still arrive after the corresponding record has expired. Having an identifier does not prove there is a session to load.

Treat that identifier as a credential. A browser that presents a valid identifier can act with whatever state the server associates with it, including a signed-in identity if you later add authentication. Keep session cookies out of application logs. In production, use HTTPS and restrict access to Redis independently of who can reach your web application.

**Key points**
- The browser carries an identifier; Redis carries the session data.
- Application instances share a repository instead of sharing process memory.
- A cookie can outlive its session record.

## Build a Cart Across Two Instances

Use the Boot-managed versions of `org.springframework.boot:spring-boot-starter-webmvc` and `org.springframework.boot:spring-boot-starter-session-data-redis`. The first runs the servlet application; the second supplies Redis-backed session support. This example uses the default non-indexed Redis repository. It looks up sessions by identifier, which is all the cart needs.

Put the settings in `application.yml`. Both application processes use the same Redis endpoint and the same **namespace**, a prefix that separates their session keys from keys owned by other applications.

```yaml
server:
  port: ${PORT:8080}
  servlet:
    session:
      timeout: 20m
      cookie:
        http-only: true
        same-site: lax
        secure: ${SESSION_COOKIE_SECURE:true}

spring:
  data:
    redis:
      host: ${REDIS_HOST:127.0.0.1}
      port: ${REDIS_PORT:6379}
  session:
    data:
      redis:
        namespace: harbor:cart:session
        flush-mode: on-save
        save-mode: on-set-attribute
```

`HttpOnly` prevents browser scripts from reading the cookie through the normal cookie API. `SameSite=Lax` limits when the browser sends it on cross-site requests. `Secure` restricts it to secure transport. This example leaves `Secure` enabled by default and disables it explicitly for the local HTTP exercise. None of these flags supplies authentication or replaces protection against cross-site request forgery, in which another site induces a browser to make an unwanted authenticated request.

Place the entry point and the controller in separate Java source files in `com.example.session`. The entry point starts Boot and makes the controller discoverable in the same package.

```java
package com.example.session;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class HarborCartApplication {

    public static void main(String[] args) {
        SpringApplication.run(HarborCartApplication.class, args);
    }
}
```

The cart stores a small, serializable list of item IDs, not full product objects. A read of an empty cart does not create a session. On a write, the controller sets the entire attribute explicitly. That call matters because `on-set-attribute` tracks assignments, not mutations inside arbitrary Java objects.

```java
package com.example.session;

import java.util.ArrayList;
import java.util.List;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSession;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/cart")
public class CartController {

    private static final String CART_ITEM_IDS = "cartItemIds";

    @GetMapping
    public List<Long> read(HttpServletRequest request) {
        return List.copyOf(readItemIds(request.getSession(false)));
    }

    @PostMapping("/items/{itemId}")
    public List<Long> add(@PathVariable("itemId") long itemId, HttpServletRequest request) {
        HttpSession session = request.getSession();
        List<Long> itemIds = readItemIds(session);
        itemIds.add(itemId);
        session.setAttribute(CART_ITEM_IDS, itemIds); // Marks this attribute for saving.
        return List.copyOf(itemIds);
    }

    private static List<Long> readItemIds(HttpSession session) {
        if (session == null || !(session.getAttribute(CART_ITEM_IDS) instanceof List<?> stored)) {
            return new ArrayList<>();
        }
        List<Long> itemIds = new ArrayList<>(stored.size());
        for (Object item : stored) {
            itemIds.add(Long.class.cast(item));
        }
        return itemIds;
    }
}
```

Returning a copy also keeps the object passed to the response writer separate from the mutable object registered as session state. This endpoint is a storage demonstration: it does not check inventory, authenticate the shopper, bound the cart size, or coordinate simultaneous updates.

```mermaid
flowchart TD
    Request["Cart request"]
    Read["GET cart"]
    Write["POST cart item"]
    Find["Find existing session only"]
    Create["Find or create session"]
    Reply["Return item IDs"]
    Assign["Set cartItemIds"]
    Request --> Read
    Request --> Write
    Read --> Find
    Find --> Reply
    Write --> Create
    Create --> Assign
    Assign --> Reply
```

1. **Cart request** reaches one of two controller methods: **GET cart** reads state, and **POST cart item** changes it.
2. **GET cart** takes the **Find existing session only** path through `getSession(false)`. With no matching session, it proceeds to **Return item IDs** with an empty list and does not allocate a new session.
3. **POST cart item** takes the **Find or create session** path through `getSession()`. It reuses the session when it can; otherwise it creates one.
4. The write then reaches **Set cartItemIds**, assigning the updated list so the repository can save the attribute. It finishes at **Return item IDs** with a copy of that list.

Start Redis for the local exercise, then run the packaged Boot application in two terminals. Substitute your executable JAR path for `app.jar`. The Redis port is bound to the local machine; the example is not a production Redis configuration.

```bash
docker run --rm --name harbor-session-redis \
  -p 127.0.0.1:6379:6379 -d redis:8

PORT=8080 SESSION_COOKIE_SECURE=false java -jar app.jar
```

```bash
PORT=8081 SESSION_COOKIE_SECURE=false java -jar app.jar
```

In a third terminal, use a cookie jar, a file where `curl` stores cookies for a later request. Use `localhost` for both URLs. Cookies are not scoped by port, so `curl` can send the cookie issued by the first process to the second.

```bash
curl --silent --show-error --fail-with-body \
  --cookie-jar cart.cookies \
  --request POST http://localhost:8080/cart/items/42

curl --silent --show-error --fail-with-body \
  --cookie cart.cookies \
  http://localhost:8081/cart
```

Both response bodies contain `[42]`. Stop the process on port `8080` and repeat the second command. As long as the Redis record still exists, port `8081` can return the same cart without contacting the process that created it.

**Key points**
- Both instances need the same Redis destination, namespace, and compatible session serialization.
- Use `getSession(false)` when a read should not create session state.
- With `on-set-attribute`, assign the modified value using `setAttribute`.

## Under the Hood

At application startup, Boot configures Redis connectivity and Spring Session registers `SessionRepositoryFilter` in the servlet filter chain. A **servlet filter** runs around the rest of request processing: it can wrap the incoming request, pass it down the chain, and perform work as the response is finalized. Spring Session installs its filter before components that need to access the session, including the Spring Security filter chain if present.

For this configuration, `RedisSessionRepository` implements `SessionRepository`, the interface for creating, finding, saving, and deleting sessions. `CookieHttpSessionIdResolver` reads session identifiers from cookies and writes or clears the response cookie. The default cookie name is `SESSION`. These components are built at startup and reused; they do not load each customer’s session at startup.

At request time, `SessionRepositoryFilter` passes wrapped request and response objects down the chain. A **wrapper** implements the same servlet interface while changing selected operations. The request wrapper intercepts `getSession(...)`; the response wrapper lets the filter save state before a response commit, the point at which the status and headers are sent and a new cookie can no longer be added.

Here is what happens when `POST /cart/items/42` arrives without a session cookie. `App` is downstream servlet processing, including `CartController`. `Filter` represents `SessionRepositoryFilter` and its wrappers. `Repo` is `RedisSessionRepository`.

```mermaid
sequenceDiagram
    participant Web as Browser
    participant F as Filter
    participant A as App
    participant R as Repo
    participant D as Redis
    Web->>F: POST item 42
    F->>A: Pass wrapped request
    A->>F: Call getSession
    F->>R: Create session
    R-->>F: Return new session
    F-->>A: Return HttpSession
    A->>F: Set cartItemIds
    A->>F: Write response
    F->>R: Save session
    R->>D: Write fields and expiry
    D-->>R: Acknowledge writes
    R-->>F: Return from save
    F-->>Web: Send cookie and cart
```

1. **Browser** sends `POST item 42` without an identifier, and **Filter** receives the request.
2. **Filter** uses `Pass wrapped request` to give **App** a request whose session methods route through Spring Session. A request that never uses the session need not load one just because the filter ran.
3. **App** issues `Call getSession` against the request wrapper in **Filter**. The cookie resolver supplies no identifier for this first request.
4. **Filter** asks **Repo** to `Create session`. With `on-save` flushing, **Repo** can `Return new session` with its identifier and metadata before it writes anything to **Redis**.
5. **Filter** uses `Return HttpSession` to hand **App** the servlet-facing adapter for that in-memory session.
6. **App** uses `Set cartItemIds` on that adapter. **Filter** passes the assignment to the repository’s session object, which records the changed attribute for the next save.
7. **App** starts to `Write response`. **Filter** saves at response commit when necessary and also finalizes the session as the filter chain exits. The diagram shows the save before the first response commit.
8. **Filter** calls `Save session` on **Repo**. The repository uses Spring Data Redis to `Write fields and expiry` to **Redis**. These are logical operations, not a promise of one command or one network round trip.
9. **Redis** returns `Acknowledge writes` for the operations. **Repo** then executes `Return from save` to **Filter**. A successful acknowledgement is not a guarantee that the session will survive a Redis process failure.
10. **Filter** uses `Send cookie and cart` to return the response to **Browser**. The cookie resolver adds the new identifier to the response headers; the response body contains the item IDs.

On `GET /cart`, `getSession(false)` takes a different branch. `CookieHttpSessionIdResolver` extracts and decodes the identifier from `SESSION`. The request wrapper calls `RedisSessionRepository.findById(...)`. The repository reads the session hash, reconstructs the session from its metadata and attributes, and checks whether the session is expired. A missing or expired record means there is no session to return. A Redis connection error is different: the repository did not establish whether the record exists.

The hash has metadata fields such as `creationTime`, `lastAccessedTime`, and `maxInactiveInterval`, plus one field per attribute, such as `sessionAttr:cartItemIds`. The default serializer uses Java serialization for the stored values. On a successful lookup, the wrapper retains the session for that request, so another `getSession()` in the same request can reuse it instead of reading the cart from Redis again. Spring Session updates the last access time for the resolved session. The end-of-request save can therefore write metadata and refresh expiry even when the controller only read the cart.

Two settings govern different dimensions of that save. **Flush mode** controls *when* changes go to Redis: `on-save` defers them to a repository save, whereas `immediate` can write changes as they happen. **Save mode** controls *which* attributes are considered changed: `on-set-attribute` records explicit assignments and removals instead of writing back everything that was loaded. Neither setting turns a controller’s read, edit, and save into one atomic operation.

In this synchronous MVC example, the servlet request thread runs the controller and waits for Redis operations on the session path. With Boot’s default Lettuce client, client I/O threads handle socket traffic, but the synchronous repository call still holds up the request thread. This is why a slow Redis server can fill the servlet thread pool even when the controller itself does very little work.

### See It Yourself

In the local Redis instance, scan the namespace after adding the item. `SCAN` walks the keyspace incrementally; `redis-cli --scan` handles the repeated calls.

```bash
docker exec harbor-session-redis redis-cli --scan \
  --pattern 'harbor:cart:session:sessions:*'
```

Copy the full session key returned by the scan. Use `HKEYS` to display field names without displaying cart values, and `TTL` to see the remaining lifetime in seconds.

```bash
SESSION_KEY='paste-the-full-session-key-here'
docker exec harbor-session-redis redis-cli HKEYS "$SESSION_KEY"
docker exec harbor-session-redis redis-cli TTL "$SESSION_KEY"
```

Run the cart `GET` again and recheck `TTL`. If you leave a measurable gap before the request, you can see the idle lifetime refreshed. `TTL` reports `-2` for a missing key and `-1` for a key with no expiry. For a Java-side trace, put breakpoints in `RedisSessionRepository.findById(...)` and `RedisSessionRepository.save(...)`. The `GET` with a valid cookie reaches both; a `GET` without a cookie does not need to look up a session by ID.

**Key points**
- `SessionRepositoryFilter` replaces the session behavior of the request before the controller sees it.
- A session read can produce a Redis write because access time and expiration must be maintained.
- Flush mode chooses when to write; save mode chooses which attributes to write.
- Redis client I/O threads do not make the synchronous servlet session path nonblocking.

## Where It Breaks Under Load

A Redis-backed session lets any instance handle a request. It does not let any instance safely overwrite another instance’s changes. Suppose the cart initially contains `[42]`. Two requests add items `7` and `9` at the same time. Both can load `[42]` before either saves. They compute different results and write them to the same `sessionAttr:cartItemIds` field.

```mermaid
sequenceDiagram
    participant A as Request A
    participant R as Redis
    participant B as Request B
    A->>R: Read cart
    R-->>A: Return 42
    B->>R: Read cart
    R-->>B: Return 42
    A->>R: Save 42 and 7
    B->>R: Save 42 and 9
    R-->>B: Acknowledge write
    Note over R: Stored cart is now [42, 9]
```

1. **Request A** sends `Read cart` to **Redis**, which uses `Return 42` to give A the original cart.
2. **Request B** sends its own `Read cart`. **Redis** also uses `Return 42` for B because neither request has saved yet.
3. **Request A** sends `Save 42 and 7`. **Redis** stores the updated cart attribute.
4. **Request B** sends `Save 42 and 9`, computed from the earlier value rather than A’s update. **Redis** replaces the same field.
5. **Redis** sends `Acknowledge write` to B. The note `Stored cart is now [42, 9]` shows the resulting field value, not the reply. Item `7` is gone even though A saved successfully. This is a **lost update**.

There is a separate bug you can hit with just one request. The following helper appends to the list it obtained from the session but never calls `setAttribute`. It can return the expected items to the current request even though `on-set-attribute` does not mark the cart for persistence.

```java
package com.example.session;

import java.util.List;

import jakarta.servlet.http.HttpSession;

public final class InPlaceCartMutation {

    private InPlaceCartMutation() {
    }

    public static List<Long> append(HttpSession session, long itemId) {
        @SuppressWarnings("unchecked")
        List<Long> itemIds = (List<Long>) session.getAttribute("cartItemIds");
        itemIds.add(itemId); // Wrong: changes the object but does not mark the attribute.
        return List.copyOf(itemIds);
    }
}
```

The controller’s copy, append, and `setAttribute` sequence fixes the missing write. It does not fix concurrent overwrites. Changing flush mode can move the write earlier, but both requests can still start with the same old value. Synchronizing a Java method also does not help across processes: the monitor that grants one thread access exists only in that process.

If the business rule is that both additions must survive, store a cart identifier in the session and move the items to a store with an operation that expresses the rule. For a PostgreSQL cart that stores one row per item and quantity, put a unique constraint on `(cart_id, item_id)` and increment the stored quantity with one statement. In this example, `4101` is the cart identifier; `42` is the item identifier.

```sql
INSERT INTO cart_item (cart_id, item_id, quantity)
VALUES (4101, 42, 1)
ON CONFLICT (cart_id, item_id)
DO UPDATE SET quantity = cart_item.quantity + EXCLUDED.quantity;
```

The increment uses the stored row on conflict, not a quantity read earlier into a session object. The first insert creates the row; a concurrent addition of the same item increments it. In the real endpoint, bind both identifiers as parameters and verify that the caller can modify the cart. If retries must not count the same click twice, handle duplicate operation IDs separately; an atomic increment does not deduplicate requests.

Redis memory pressure has its own failure modes. **Eviction** removes a key to make room for other keys. If a policy makes session keys eligible, a traffic spike in an unrelated cache can remove active carts. A namespace does not isolate memory. If you instead configure `noeviction`, Redis can reject writes that need more memory when it reaches its limit. Give session data an intentional memory budget and monitor both outcomes; tokens that point to vanished records and rejected session saves require different responses.

Plan for latency as well as capacity. Each session lookup and save consumes time on the request path, so choose a Redis timeout that fits inside the HTTP request budget. Watch session lookup and save latency, Redis errors, memory pressure, eviction counts, and active servlet threads together. If an existing session cannot be loaded because Redis is unavailable, fail the affected operation, typically with a `503 Service Unavailable` if the response has not committed. Do not catch the error and return an empty cart. If a save fails after the response is committed, you cannot replace the status then; log and count the failure without logging session IDs. Test outages on both the read and save paths.

Treat the session payload as a contract between deployed versions. During a rolling deployment, old and new processes can both encounter values written by the other. With Java serialization, incompatible class changes can turn a normal lookup into a deserialization failure. Store small values with stable types, keep Redis inaccessible to untrusted writers, and test both directions across the deployment. If a release cannot read existing sessions, plan the session reset or a compatible migration rather than discovering it in checkout traffic.

**Key points**
- `setAttribute` fixes change tracking, not concurrent lost updates.
- Use one atomic business operation when simultaneous cart edits must all survive.
- A Redis error is not evidence of a missing session.
- Set memory, timeout, and serialization policies for sessions as deliberately as for other dependencies.

## What Redis-Backed Sessions Is NOT

```mermaid
flowchart TD
    State["Browser-associated state"]
    Lookup["Resolve state by session ID"]
    Identity["Verify who the caller is"]
    Durable["Keep records after expiry"]
    Atomic["Preserve concurrent edits"]
    State --> Lookup
    State --> Identity
    State --> Durable
    State --> Atomic
```

1. **Browser-associated state** raises four different design questions. The fact that each question involves the same browser does not make them one responsibility.
2. **Resolve state by session ID** is the job of the Redis-backed session repository. It loads and saves state tied to that identifier.
3. **Verify who the caller is** belongs to the authentication layer. Moving session storage does not establish or check a user’s identity.
4. **Keep records after expiry** belongs to a store and retention policy chosen for the business data. Session expiry deliberately removes the association.
5. **Preserve concurrent edits** belongs to the write operation. Sharing the session repository does not make several calls into one indivisible operation.

### Not an Authentication System

Spring Session can store session-backed security state if Spring Security is configured to use it. It does not validate credentials, decide who can call `/cart`, or define logout behavior for your application. If the application adds login, let the security layer own the sign-in flow, including changing the session identifier on authentication so an identifier known before login cannot be reused as the authenticated session.

### Not a Durable Cart Database

A session is disposable by design. A customer can lose the cookie, allow the session to expire, or sign out. Configuring Redis persistence does not change those rules. If the requirement is “show my cart when I sign in on a different device next week,” store the cart under an account or cart identifier in a durable application store. Keep only the association needed for this browser’s current interaction in the session.

### Not a Transaction Across Requests

A Redis command acts on Redis data, but loading a session, running a controller, and saving the session are separate actions. A database transaction around a service method controls work in that transaction; it does not automatically include the session filter’s later save. If placing an order succeeds and clearing the session cart fails, the order must still have a reliable record. Use that durable record to decide what happened, not the contents of the next session read.

**Key points**
- Spring Session stores security state only when a security layer supplies it.
- Session expiry is not a business retention policy.
- Session writes do not extend a database transaction or coordinate concurrent requests.

## Putting It All Together

Use Redis-backed sessions when multiple instances need to share small amounts of disposable browser state and you are willing to make Redis a request dependency. If an endpoint has no cross-request state, avoid creating a session. If user data must outlive a browser session, put that data in its own store and let the session carry only the reference.

```mermaid
flowchart TD
    Request["Cart request"]
    Resolve["Resolve session ID"]
    Session["Read session from Redis"]
    Found["Use cart reference"]
    Missing["No session found"]
    Failed["Session lookup failed"]
    App["Read or update cart store"]
    Fresh["Return empty cart"]
    Create["Create cart and session if allowed"]
    Error["Return service error"]
    Request --> Resolve
    Resolve -->|"ID available"| Session
    Resolve -->|"No ID"| Missing
    Session -->|"Found"| Found
    Session -->|"Missing or expired"| Missing
    Session -->|"Redis error"| Failed
    Found --> App
    Missing -->|"GET"| Fresh
    Missing -->|"Write"| Create
    Failed --> Error
```

1. **Cart request** enters the application, which starts **Resolve session ID** when it needs browser state. With an ID, it takes **Read session from Redis**. With no ID, it reaches **No session found** without a Redis lookup.
2. `Found` leads to **Use cart reference**. For the production design with durable carts, that reference identifies a cart in another store. **Read or update cart store** performs the requested operation and enforces the cart’s own write rules.
3. `Missing or expired` also leads to **No session found**. A `GET` takes **Return empty cart** without creating a session. A write takes **Create cart and session if allowed**.
4. `Redis error` leads to **Session lookup failed**. **Return service error** tells the client the operation could not establish session state; it does not claim that the cart is empty.

Before shipping, verify the cases that establish those distinctions. Write through one process, read through another, and stop the first process while keeping Redis available. For expiry, start both processes with `SERVER_SERVLET_SESSION_TIMEOUT=5s`, repeat the cookie-jar exercise, and then wait longer than five seconds without accessing that session. A later `GET` should return an empty cart without allocating another session. Use this short setting only for the exercise.

For the outage case, first obtain a cookie that still resolves, then stop the local Redis container and repeat `GET /cart` with that cookie. The sample controller lets the failure surface; it does not configure a `503` response on its own. In the production application, verify that your error handling covers failures from session access in the filter chain as well as inside the controller. Run simultaneous additions against the durable cart design and check the stored quantities, not just the responses: a response can look right while a later write overwrites it.

Harbor Shop’s change is small at the controller boundary and significant at the system boundary. The browser keeps sending one cookie, the controller keeps speaking `HttpSession`, and both instances use the same session record. The engineering work is to decide what belongs in that record and preserve the difference between “it expired,” “we cannot read it,” and “the business operation succeeded.”

**Key points**
- Keep disposable browser state in the session and business state in its own store.
- Test cross-instance reads, idle expiry, Redis outages, and concurrent writes separately.
- Treat an empty cart, an unavailable session store, and a failed cart update as different outcomes.
