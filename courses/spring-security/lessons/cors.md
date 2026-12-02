# CORS

A support team moves its order dashboard to `https://desk.example.com`. The Java API stays at `https://api.example.com`. Agents can sign in, and opening an order URL directly in the browser still works. But the dashboard says it cannot load the order.

The browser’s Network panel tells a more useful story. For one request, the API returns `200` with the order, but the dashboard’s JavaScript cannot read it. For another request, the browser sends `OPTIONS`, gets `401`, and never sends the `POST` the dashboard asked for.

The team first considers making `OPTIONS` public. That might remove a `401`, but a successful status alone does not tell a browser which page may read the response. Removing authentication from the order endpoint would solve the wrong problem, too: the API still needs to know which agent is asking.

Instead, the team lets Spring Security run a CORS check before authentication. The API names the dashboard as an allowed caller, answers the browser’s permission checks, and still requires an authenticated session for every order request. The dashboard can display an order without making the API public.

**Cross-Origin Resource Sharing (CORS) is an HTTP header protocol that lets a server tell a browser which other origins may read its responses and, when a permission check is required, which requests those origins may send.**

## Why the Browser Stops You

An *origin* is a URL’s scheme, host, and port. The scheme is the part before `://`, such as `https`; the port defaults to `443` for HTTPS. The desk and API have different hosts, so they have different origins. Changing only a path, such as `/orders/42` to `/orders/43`, does not change the origin. Changing `https` to `http`, or port `443` to `8443`, does.

The browser’s *same-origin policy* restricts how a page from one origin can interact with resources from another. For JavaScript using `fetch`, a central distinction is whether the browser can **send** a request and whether the script can **read** its response. Those are different decisions. A request can reach your controller even if the script ultimately gets a network-style error instead of a response object.

Consider two calls from the dashboard. A `GET` with no custom request headers can usually go straight to the API. A `POST` with `Content-Type: application/json` needs *preflight permission*. Unless the browser can reuse a cached permission, it sends an `OPTIONS` request to ask whether the origin, method, and requested headers are allowed. `GET`, `HEAD`, and `POST` are eligible to skip preflight when their headers and other request properties meet the browser’s rules. For example, `text/plain` can qualify as a `Content-Type`; `application/json` does not. Adding an `Authorization` header also makes the request need preflight permission.

```mermaid
flowchart TD
    Fetch["Dashboard fetch"] --> Ask["New preflight needed?"]
    Ask -->|No, not required or cached| Actual["Actual order request"]
    Ask -->|Yes| Preflight["OPTIONS permission check"]
    Preflight -->|Allowed| Actual
    Preflight -->|Denied| Stop["Browser stops before actual request"]
    Actual --> Check["Browser checks response headers"]
    Check -->|Allowed| Read["Script can read response"]
    Check -->|Denied| Hide["Script gets a network-style error"]
```
1. **Dashboard fetch** asks the browser to make a request from the desk origin to the API origin.
2. At **New preflight needed?**, the browser considers the request’s properties and whether it has a matching cached permission. If no new check is needed, it sends the **Actual order request** directly.
3. Otherwise, the browser sends the **OPTIONS permission check** first. An allowed response lets it send the **Actual order request**.
4. A denied permission check leads to **Browser stops before actual request**. The controller never sees that order request.
5. After the **Actual order request**, **Browser checks response headers** determines whether the API opted in to sharing this response with the desk.
6. When allowed, **Script can read response**, including a normal application error such as `401`. Otherwise, **Script gets a network-style error**, even if the API already handled the request.

A *credentialed request* is one for which the browser is allowed to include credentials such as cookies. The dashboard uses `credentials: "include"` because it needs the API’s existing session cookie on a cross-origin request. That setting does not itself trigger preflight. Nor does it override cookie rules: the browser still decides whether the cookie is eligible for that URL. The preflight itself normally carries no session cookie.

**Key points**
- An origin is scheme, host, and port; a path is not part of it.
- A failed preflight prevents the actual request from being sent.
- A failed response check can hide a response after the API has already acted.

## Configure the API

Put the allowed origin in application configuration and make the rules specific to the order routes. This example uses `spring-boot-starter-webmvc` and `spring-boot-starter-security`. It assumes the application already has a sign-in flow that establishes an API session. The configuration below does not implement that flow or pretend that allowing an origin signs anyone in.

```yaml
# application.yml
app:
  cors:
    desk-origin: "https://desk.example.com"
```

A `CorsConfiguration` holds the policy. A `UrlBasedCorsConfigurationSource` selects a policy by request path. Passing that source directly to `http.cors` makes it clear which rules this security chain uses; you do not need a second policy on the controller. The origin is the page’s origin, not the API URL, and it has no path or trailing slash.

```java
package com.example.orders;

import java.util.List;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.cors.UrlBasedCorsConfigurationSource;

@Configuration(proxyBeanMethods = false)
public class OrderSecurityConfiguration {

    private final String deskOrigin;

    public OrderSecurityConfiguration(
            @Value("${app.cors.desk-origin}") String deskOrigin) {
        this.deskOrigin = deskOrigin;
    }

    @Bean
    SecurityFilterChain orderSecurity(HttpSecurity http) throws Exception {
        var policy = new CorsConfiguration();
        policy.setAllowedOrigins(List.of(deskOrigin));
        policy.setAllowedMethods(List.of("GET", "POST"));
        policy.setAllowedHeaders(List.of("Content-Type", "X-CSRF-TOKEN"));
        policy.setAllowCredentials(true); // The desk uses the API session cookie.
        policy.setMaxAge(600L);

        var source = new UrlBasedCorsConfigurationSource();
        source.registerCorsConfiguration("/orders/**", policy);

        return http
                .cors(cors -> cors.configurationSource(source))
                .authorizeHttpRequests(requests -> requests
                        .anyRequest().authenticated())
                .build();
    }
}
```

`GET` and `POST` are the allowed **actual** methods. You do not add `OPTIONS` just because preflight uses it: the CORS check looks at the method named in `Access-Control-Request-Method`. Likewise, `setAllowedHeaders` covers headers the browser asks permission to send. You do not add `Cookie` there. The browser controls that header itself.

The write in this example keeps Spring Security’s cross-site request forgery (CSRF) protection enabled. CSRF is an unwanted action made with a user’s browser credentials. For this example, Spring Security expects a token on the write, and the dashboard sends it in `X-CSRF-TOKEN`. Allowing that header in CORS lets the browser transmit it; it does not supply the token or validate it. The Java read endpoint returns sample data. A real order lookup must also check that the signed-in agent is allowed to see the specific order.

```java
package com.example.orders;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
public class OrderController {

    @GetMapping("/{orderId}")
    public OrderView findOrder(@PathVariable("orderId") long orderId) {
        return new OrderView(orderId, "READY");
    }

    public record OrderView(long id, String status) {
    }
}
```

Run the browser code from a page served by `https://desk.example.com`, after signing in. The first call works with the sample controller. The second function shows the request shape for a future write endpoint; the sample does not implement that handler or the application’s CSRF token delivery. Pass the token value supplied by your application, not a hard-coded string.

```javascript
const ordersUrl = "https://api.example.com/orders";

async function loadOrder(orderId) {
  const response = await fetch(`${ordersUrl}/${orderId}`, {
    credentials: "include", // The default does not send cookies cross-origin.
  });

  if (!response.ok) {
    throw new Error(`Order lookup failed: ${response.status}`);
  }
  return response.json();
}

async function addOrderNote(orderId, note, csrfToken) {
  const response = await fetch(`${ordersUrl}/${orderId}/notes`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json", // Requires a preflight.
      "X-CSRF-TOKEN": csrfToken,
    },
    body: JSON.stringify({ note }),
  });

  if (!response.ok) {
    throw new Error(`Order note failed: ${response.status}`);
  }
}
```

```mermaid
flowchart LR
    Yaml["application.yml"] --> Policy["Order CORS policy"]
    Routes["Order route pattern"] --> Source["Path-based source"]
    Policy --> Source
    Source --> Cors["Security CORS filter"]
    Cors -->|Accepted preflight| Preflight["Finish without invoking MVC"]
    Cors -->|Accepted actual request| Security["Remaining security filters"]
    Security -->|Passes security and matches the GET handler| Handler["OrderController"]
```
1. **application.yml** supplies the dashboard origin. **Order CORS policy** combines it with the allowed methods, headers, and credential setting.
2. **Order route pattern** identifies the request paths that get these rules. **Path-based source** associates the pattern with **Order CORS policy**.
3. **Path-based source** supplies rules to **Security CORS filter**, which checks the request before CSRF and authorization.
4. An accepted actual request continues through the **Remaining security filters**. CSRF and access checks still apply. An accepted preflight stops at the CORS filter instead.
5. A `GET /orders/{orderId}` that passes security is dispatched to **OrderController**. A `POST` that passes security still has no matching handler in this sample.

**Key points**
- Use an explicit origin allowlist when the browser sends session credentials.
- Configure the actual methods and requested headers, not a blanket `OPTIONS` authorization rule.
- Keep order authorization and CSRF protection separate from CORS.

## Under the Hood

At startup, the `orderSecurity` bean method creates one `CorsConfiguration` and registers it under `/orders/**`. `UrlBasedCorsConfigurationSource` stores registrations as path patterns paired with configuration objects. It is a lookup structure, not a list of responses to send. Later, the same policy object can be consulted for many different `Origin` and request header values.

The call to `http.cors(...)` configures Spring Security’s `CorsConfigurer`. When `http.build()` builds the `SecurityFilterChain`, the configurer creates a Spring Web `CorsFilter` from the supplied `CorsConfigurationSource` and adds it to the security chain. The chain holds the ordered list of servlet filters, which are components that can inspect a request, pass it on, or finish the response early. The CORS filter is ordered ahead of CSRF and the authorization decision, so an unauthenticated preflight can be answered without entering those checks.

At runtime, the servlet container invokes the application’s filter chain on the request-handling thread. `DelegatingFilterProxy` bridges to Spring Security’s `FilterChainProxy`. `FilterChainProxy` selects the **first** matching `SecurityFilterChain`; it does not run every matching chain. The example has one chain. If you later add a separate chain for `/orders/**`, the CORS configuration has to be available in the chain that actually wins.

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Servlet container
    participant F as CorsFilter
    participant P as DefaultCorsProcessor
    participant C as Remaining security filters
    participant O as Orders (write handler, if installed)
    B->>S: OPTIONS with Origin, Access-Control-Request-Method, and Access-Control-Request-Headers
    S->>F: Via the first matching security chain and its earlier filters
    F->>P: Check preflight policy
    P-->>F: Return true after writing permission headers
    F-->>S: Return without continuing the chain
    S-->>B: Send preflight response
    B->>S: POST with Origin, session cookie, and valid X-CSRF-TOKEN
    S->>F: Via the first matching security chain and its earlier filters
    F->>P: Check actual request
    P-->>F: Return true after writing sharing headers
    F->>C: Continue filter chain
    C->>O: After CSRF and access checks, dispatch through MVC
    O-->>S: Produce application response through MVC and the filters
    S-->>B: Send actual response
```
1. **Browser** sends `OPTIONS` with `Origin`, `Access-Control-Request-Method`, and `Access-Control-Request-Headers` naming the headers proposed for this write. Spring Security picks the first matching chain. `SecurityContextHolderFilter` sets up the deferred security context before **CorsFilter** runs.
2. **CorsFilter** looks up the path policy and calls **DefaultCorsProcessor**. The processor writes the permission headers and returns success. The filter returns without invoking the remaining filters, and the container sends the response.
3. **Browser** checks the preflight response. In this successful write example, the actual `POST` includes the origin, body, eligible session cookie, and valid `X-CSRF-TOKEN` value.
4. Spring Security selects a chain again for the new request. **CorsFilter** calls **DefaultCorsProcessor**, which writes the actual response’s sharing headers.
5. **CorsFilter** continues the chain. The **Remaining security filters** enforce CSRF and access rules, using the security context as needed. MVC dispatches to **Orders** only if those checks pass and the write handler is installed.
6. The container sends the application response. **Browser** checks its sharing headers before exposing it to the dashboard script.

The key branch is in `CorsFilter.doFilterInternal`. It first calls `getCorsConfiguration(request)` on the configuration source. The source resolves the request path and returns the registered policy that matches, or no policy if none matches. The filter then calls `processRequest` on its `CorsProcessor`, whose default implementation is `DefaultCorsProcessor`. If that call rejects the request, the filter returns immediately. If the request is a preflight, the filter also returns immediately, even when accepted. Otherwise, the filter calls the next filter.

`DefaultCorsProcessor` uses `CorsUtils` to tell CORS requests from other traffic. The mere presence of `Origin` does not make a same-origin request cross-origin. And an arbitrary `OPTIONS` request is not automatically a preflight: the preflight shape includes both `Origin` and `Access-Control-Request-Method`. Those distinctions let an ordinary request continue without being treated as a permission check.

For a cross-origin request, the default processor skips policy validation if the response already contains `Access-Control-Allow-Origin`. Otherwise, with a matching policy, it rejects a disallowed origin or method with `403`. For a preflight that requests headers, it also rejects with `403` if none of those headers are allowed. If only some are allowed, Spring can return a successful status listing that subset; the browser still blocks the actual request if a required header is missing from the response. If no policy matches, the processor rejects a preflight but can let an actual request continue without CORS sharing headers. That difference matters: an absent policy and a rejecting policy can both look like a browser CORS failure, yet have different effects on whether the controller runs.

For an accepted preflight, the processor writes the allowed origin and permission information, such as the allowed methods and requested headers that passed the check. For an accepted actual request, the important headers in this example are `Access-Control-Allow-Origin: https://desk.example.com` and `Access-Control-Allow-Credentials: true`. The origin must match the page’s origin; the credential header tells the browser that a credentialed response can be shared. The processor also adds `Vary` entries for `Origin`, `Access-Control-Request-Method`, and `Access-Control-Request-Headers`. `Vary` tells an HTTP cache which request headers may affect the response it stores.

This is synchronous work on the thread already handling the request. Spring does not start a worker or call a database to decide whether the origin is in the list. The network cost comes from the two independent HTTP requests: for an uncached preflight, the browser waits for the `OPTIONS` round trip before it can send the `POST`. The `POST` can land on a different server instance, so both instances need consistent rules. No server-side permission record links the two requests.

### See It Yourself

Set breakpoints in `FilterChainProxy.doFilterInternal`, `CorsFilter.doFilterInternal`, and `DefaultCorsProcessor.processRequest`. From the desk page, invoke the JSON write call and use the browser’s Network panel to identify the preflight. If the browser already cached a successful permission check, use a fresh browser context for the experiment.

Inspect the selected chain first, then the policy returned for the order path. On `OPTIONS`, watch the filter return without calling the next filter. On the actual request, watch it continue. With the sample controller alone, there is no `POST` handler to reach, but you can still observe the two CORS decisions. If the actual request is denied by a later filter, inspect whether the response already has the sharing headers: that tells you why the script may see a readable security error rather than a network-style error.

**Key points**
- Spring builds the filter chain at startup and looks up the path policy per request.
- `CorsFilter` finishes preflights before the rest of the security chain runs.
- An accepted preflight does not authenticate or authorize the actual request.
- A preflight is a separate HTTP exchange, not a background task inside Spring.

## Failures You See in Production

Start by finding the first failing exchange. If the browser shows an `OPTIONS` request but no `POST`, check the preflight at the public API hostname. If the `POST` is present, inspect its status and headers as well. A proxy or gateway, meaning a server that receives traffic before the application, might have generated a redirect or an error before Spring saw the request.

```mermaid
flowchart TD
    Report["Dashboard reports fetch failure"] --> Sent["Actual request sent?"]
    Sent -->|No| Preflight["Preflight sent?"]
    Preflight -->|Yes| Options["Inspect OPTIONS at public API"]
    Preflight -->|No| Network["Check browser and network errors"]
    Options --> Policy["Check policy and gateway routing"]
    Sent -->|Yes| Received["HTTP response received?"]
    Received -->|No| Network
    Received -->|Yes| Response["Inspect actual API response"]
    Response --> Shared["Sharing headers present and valid?"]
    Shared -->|No| Layer["Find layer that produced response"]
    Shared -->|Yes| Status["Diagnose HTTP status and its source"]
```
1. **Dashboard reports fetch failure** is the symptom. At **Actual request sent?**, use the Network panel to see whether the requested `POST` was sent.
2. If not, check **Preflight sent?** If yes, **Inspect OPTIONS at public API** and compare the origin, requested method and headers, and response with what the browser needed. If neither exchange was sent, **Check browser and network errors**.
3. At **Check policy and gateway routing**, confirm that the public endpoint forwards `OPTIONS` to the right service or answers it with the intended policy.
4. If the actual request was sent, check **HTTP response received?** If not, investigate the network failure. Otherwise, **Inspect actual API response** and ask **Sharing headers present and valid?** Presence alone is not enough; the origin and credential settings must match the request.
5. If the headers fail that check, **Find layer that produced response**. An edge-generated error or duplicate header from two layers can make a response unreadable.
6. If the headers pass, **Diagnose HTTP status and its source**. A gateway can return a readable error without reaching Spring. For a Spring-generated error, `401` can point to authentication and `403` to CSRF or authorization. A readable status is not itself a failed browser CORS check.

Use `curl` to send the preflight shape explicitly. It prints the raw HTTP response; it does not make the browser’s decision for you. Send neither a session cookie nor a CSRF token in this probe. The browser’s preflight advertises the **name** of the CSRF header, not its value.

```bash
curl -i -X OPTIONS 'https://api.example.com/orders/42/notes' \
  -H 'Origin: https://desk.example.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-csrf-token'
```

For the sample policy, expect a successful status and headers that allow the desk origin, credentialed sharing, `POST`, and both requested header names. Header name casing and list formatting are not the point. Repeat the probe with `https://preview.example.com` as the origin. That origin is not in the policy: if the request reaches the sample Spring filter unchanged, the filter rejects it with `403`. Testing both cases catches a policy that is too broad as well as one that is too narrow.

### Keep the Origin List Narrow

A tempting shortcut is to permit any origin when preview deployments start breaking. The following class shows the wrong combination. It compiles, but the framework does not accept this policy for a credentialed CORS request: `Access-Control-Allow-Origin: *` cannot be used for credentialed response sharing. Configuring an origin pattern that matches every origin can instead cause the server to echo each matching origin, which is not the same as making the policy safe.

```java
package com.example.orders;

import java.util.List;

import org.springframework.web.cors.CorsConfiguration;

public final class InvalidCredentialedCorsPolicy {

    public CorsConfiguration create() {
        var policy = new CorsConfiguration();
        policy.setAllowedOrigins(List.of("*")); // Invalid with credentials enabled.
        policy.setAllowCredentials(true);
        return policy;
    }
}
```

The right fix is the explicit origin in `OrderSecurityConfiguration`. Give a staging API its own configured staging desk origin. Do not reflect the incoming `Origin` header just because it is present. An approved origin means you trust the scripts running there to read the API’s credentialed responses, not just that you recognize its domain name.

### Budget for the Extra Request

`Access-Control-Max-Age` lets the browser cache a successful preflight decision. The example asks for `600` seconds; browsers may cap that value. The permission cache is separate from the normal HTTP response cache. A browser that already ran the check might reuse a permission result that a fresh browser context, a different URL, or a request with different header names cannot reuse. Under load, monitor `OPTIONS` request volume and latency separately from order reads and writes. A spike in preflights can consume gateway and application capacity even when business traffic is steady.

Choose one layer to own the CORS headers for a given route. If the application owns them, configure the gateway to pass them through without adding a second `Access-Control-Allow-Origin`. Preserve the relevant `Vary` values when a cache is involved. `Vary` is not a reason to put personalized order responses in a shared cache; it describes response variation, not which users may share data.

**Key points**
- Inspect the public HTTP response, not just what the controller logged.
- Test an allowed origin and a denied origin before shipping a policy change.
- A preflight cache reduces round trips; it does not remove the cost for cold requests.
- Assign one owner for CORS headers on each route.

## What CORS Is NOT

```mermaid
flowchart LR
    Request["Request and response"] --> Browser["Browser sharing decision"]
    Request --> Access["API access decision"]
    Request --> Intent["Write intent check"]
    Request --> Client["Direct HTTP client"]
```
1. **Request and response** is the HTTP exchange each of these mechanisms sees from a different perspective.
2. **Browser sharing decision** uses CORS to decide whether to send a preflighted request and whether to expose the actual response to the page.
3. **API access decision** uses authentication and authorization to establish who is calling and what that caller may do.
4. **Write intent check** uses CSRF protection to verify a browser-backed write independently of whether the caller may read its response.
5. **Direct HTTP client** can inspect the HTTP response without a browser’s CORS check, but it is still subject to server-side access controls.

### Not Authentication or Authorization

`Origin` identifies the calling page’s origin in a browser request. It is not an agent ID, a role, or proof that the caller owns the order. A non-browser client can set that header itself. Keep the access rule that requires an authenticated session, and check order-specific access in the application. If you remove those checks, CORS cannot replace them.

### Not CSRF Protection

Some browser requests can be sent without preflight. A page can, for example, submit a cross-origin HTML form without gaining the right to read its response. Whether cookies accompany that request depends on the browser’s cookie rules. If an endpoint accepts such a write and the server does not reject it, hiding its response does not undo the write. Keep CSRF protection for the cookie-authenticated API. Do not disable it just because a preflight succeeds and the following `POST` returns `403`.

### Not a Network Boundary

`curl` and a Java service using `RestClient` do not apply the browser’s response-sharing policy. A direct caller can omit `Origin`; your server must still enforce its own access rules. On the browser side, changing `fetch` to `mode: "no-cors"` does not grant access to the order JSON. This mode restricts what the script can send. If a cross-origin fetch in this mode succeeds, it returns an *opaque response*: the script cannot inspect the underlying HTTP status, body, or headers.

**Key points**
- Treat `Origin` as CORS input, not as client identity.
- Prevent unwanted writes on the server; unreadable responses are not protection.
- Keep browser sharing rules separate from the API’s network and access boundaries.

## Putting It All Together

For the desk rollout, verify three outcomes at the public API. The allowed desk can read an order with a valid session. An unlisted origin cannot pass the same JSON write preflight. And a preflight that passes does not turn an invalid session or missing CSRF token into a valid write. These checks exercise different decisions; a single happy-path `200` does not cover them.

```mermaid
flowchart TD
    Start["Desk rollout"] --> Read["Allowed desk reads order"]
    Read --> Deny["Unlisted origin preflight fails"]
    Deny --> Write["Write still needs session and token"]
    Write --> Ship["Ship one policy per route"]
```
1. **Desk rollout** begins at the real browser origin and public API hostname, so the check includes the gateway and the browser’s cookie rules.
2. **Allowed desk reads order** verifies the actual response headers and confirms that the browser can read JSON using the signed-in API session.
3. **Unlisted origin preflight fails** verifies that the same route does not give an arbitrary page permission to send the JSON write.
4. **Write still needs session and token** verifies, once the write endpoint exists, that passing preflight does not bypass authentication or CSRF validation.
5. **Ship one policy per route** means deploying the same allowlist on the instances serving that route and making one layer responsible for its CORS headers.

If the dashboard and API are always deployed together, consider serving the API under `https://desk.example.com/api/` through the desk’s gateway. Then the browser calls the same origin, even if the gateway forwards to a separate Java service. That removes the browser’s CORS configuration and preflight cost for these routes, at the price of owning that gateway routing. It does not remove the need for authorization or CSRF protection. Use CORS when the browser genuinely needs to cross origins, not merely because the services run on different hosts internally.

**Key points**
- Verify an allowed read, a denied preflight, and a write rejected by server-side controls.
- Debug the preflight and the actual response as separate HTTP exchanges.
- Prefer same-origin routing when independent browser origins are not a requirement.
