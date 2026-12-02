# CORS and CSRF

Your operations console runs at `https://console.example.test`. Its API runs at `https://api.example.test`. Saving a digest preference works from your HTTP client but fails from the console. The browser sees two different **origins**: an origin is the combination of scheme, host, and port, and these hosts differ.

The API signs users in with a **session**, a server-side record of the signed-in user. The browser holds a cookie that identifies that session. Before sending the console’s cross-origin JSON write, the browser sends an `OPTIONS` request to ask whether the API allows it. This preliminary request is called a **preflight**. The API must be able to answer it without a session cookie.

You grant the console access, and now the write reaches the API but returns `403 Forbidden`. That is a different failure. A browser can attach a session cookie automatically, so the cookie alone does not show that the user intended the write. **Cross-site request forgery**, or CSRF, is when another site induces a browser to make an unwanted request using credentials the browser supplies for the user.

The fix is to answer two questions separately. Allow the console’s origin to make the browser request. Then require the console to fetch a session-bound value, called a **CSRF token**, and explicitly include it when saving the preference.

**Cross-Origin Resource Sharing (CORS) tells a browser which cross-origin requests and responses it may allow, while CSRF protection checks for a token that the browser does not attach automatically with the session cookie.**

## Two Questions at the Browser Boundary

Start with the question the browser asks: *May this page make this cross-origin call and read the response?* The API answers with CORS response headers. For a request that requires preflight, the headers also determine whether the browser sends the actual request at all. For a request that does not require preflight, the browser can send the request before it knows whether the page may read the response.

A cross-origin `GET` without custom request headers generally does not need a preflight. A `POST` with `Content-Type: application/json` does. So does adding `X-CSRF-TOKEN`, the request header this API uses to carry the token. Including credentials is a separate decision: a credentialed `GET` can still go directly to the API.

The server asks a different question: *Does this request supply the token expected for this session?* A page cannot pass that check just by causing the browser to send a cookie. The page needs to obtain the token and explicitly send it. The server still has to check who the user is and what that user is allowed to change.

```mermaid
flowchart TD
    Start["Console initiates a fetch"] --> Need{"Preflight permission needed?"}
    Need -->|Yes| Cached{"Matching preflight permission cached?"}
    Cached -->|No| Probe["Browser sends OPTIONS"]
    Cached -->|Yes| Actual
    Probe --> Grant{"Preflight accepted?"}
    Grant -->|No| Stop["Browser withholds actual request"]
    Grant -->|Yes| Actual["Browser sends actual request"]
    Need -->|No| Actual
    Actual --> Reply["API applies security and responds"]
    Reply --> Read["Browser checks response access"]
```

1. **Console initiates a fetch** starts at the browser, which checks **Preflight permission needed?** using the request method and headers.
2. If yes, the browser checks **Matching preflight permission cached?** On a miss, **Browser sends OPTIONS** asks about the intended method and headers without sending the session cookie. At **Preflight accepted?**, the browser checks the API’s answer against what it requested.
3. If the answer is insufficient, **Browser withholds actual request**. At that point, there is no write for the controller to reject or accept.
4. If the preflight succeeds, matching permission is cached, or no preflight permission is needed, **Browser sends actual request**. That request can include the session cookie and the CSRF header.
5. **API applies security and responds** means the API can reject the request before its controller runs. At **Browser checks response access**, the browser separately decides whether the page can read that response, even if it is an error.

An **origin** is not the same thing as a **site**. For the cookie rules in this example, the two HTTPS hosts are part of the same site, `example.test`, even though they are different origins. This distinction explains why a `SameSite=Lax` cookie can work here while CORS is still required. The console must also ask `fetch` to include credentials on the cross-origin call.

**Key points**
- CORS controls browser access across origins; it does not establish user intent.
- A failed preflight prevents the actual request, but a blocked response does not prove the request never ran.
- Cookie rules use sites, while CORS uses origins.

## A Session API With an Explicit Browser Policy

Build a servlet application with Spring MVC and Spring Security. The API exposes an authenticated `GET /csrf` to issue the token, plus `GET` and `POST /preferences/digest` to read and update the signed-in user’s preference. The preferences live in memory so you can see the security behavior without setting up a database.

Use this `pom.xml`. The test dependencies let the final section exercise the actual filter chain through Spring MVC’s test client.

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
    <artifactId>browser-policy</artifactId>
    <version>0.0.1-SNAPSHOT</version>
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
            <artifactId>spring-boot-starter-security</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.security</groupId>
            <artifactId>spring-security-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

In `application.yml`, configure a local teaching account and the session cookie. `Secure` restricts the cookie to HTTPS; `HttpOnly` prevents page scripts from reading it. Omit the cookie domain so the cookie is host-only: it goes to the API host, not to every sibling host.

```yaml
spring:
  security:
    user:
      name: learner
      password: "${LESSON_PASSWORD}"

server:
  forward-headers-strategy: framework
  servlet:
    session:
      cookie:
        secure: true
        http-only: true
        same-site: lax
```

For the browser exercise, serve a page at `https://console.example.test` and route `https://api.example.test` to Boot’s HTTP port through a local HTTPS reverse proxy. Both names must resolve, and the browser must trust their certificates. The forwarded-header setting lets Boot use the public HTTPS address for redirects. Keep the upstream private and have the proxy strip incoming forwarding headers before setting trusted ones. Set `LESSON_PASSWORD` locally, then run `mvn spring-boot:run`.

```java
package com.example.browserpolicy;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class BrowserPolicyApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(BrowserPolicyApplication.class, arguments);
    }
}
```

A `SecurityFilterChain` pairs a request matcher with an ordered list of security filters, the components that inspect a matching request before it reaches the controller. Give that chain one CORS policy source. Apply the policy only to the two paths the console needs; the login page is a top-level navigation on the API host, not a cross-origin `fetch`.

```java
package com.example.browserpolicy;

import java.util.List;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.cors.UrlBasedCorsConfigurationSource;

@Configuration(proxyBeanMethods = false)
public class BrowserSecurity {

    @Bean
    SecurityFilterChain browserChain(
            HttpSecurity http, UrlBasedCorsConfigurationSource browserCors) throws Exception {
        return http
                .cors(cors -> cors.configurationSource(browserCors))
                .csrf(Customizer.withDefaults()) // Keep the token check for session writes.
                .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .formLogin(login -> login.defaultSuccessUrl("/session-ready", true).permitAll())
                .build();
    }

    @Bean
    UrlBasedCorsConfigurationSource browserCors() {
        var policy = new CorsConfiguration();
        policy.setAllowedOrigins(List.of("https://console.example.test")); // Exact origin.
        policy.setAllowedMethods(List.of("GET", "POST"));
        policy.setAllowedHeaders(List.of("Content-Type", "X-CSRF-TOKEN"));
        policy.setAllowCredentials(true);
        policy.setMaxAge(600L);

        var source = new UrlBasedCorsConfigurationSource();
        source.registerCorsConfiguration("/csrf", policy);
        source.registerCorsConfiguration("/preferences/digest", policy);
        return source;
    }
}
```

The allowed methods are the methods of the *actual request*. You do not list `OPTIONS` just to allow preflights: the CORS filter handles the probe and tests the method named in `Access-Control-Request-Method`. `setAllowCredentials(true)` tells the browser it may expose a credentialed response to the allowed origin; it does not tell the browser which cookies to send.

The controller takes the CSRF token from Spring Security, not from an incoming header. It returns the header name and the value to send. `Cache-Control: no-store` tells browsers and intermediaries not to store this session-specific response.

```java
package com.example.browserpolicy;

import java.security.Principal;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class BrowserApi {

    private final ConcurrentMap<String, DigestPreference> preferences =
            new ConcurrentHashMap<>();

    @GetMapping(value = "/session-ready", produces = MediaType.TEXT_PLAIN_VALUE)
    public String sessionReady() {
        return "Signed in. Return to the console.";
    }

    @GetMapping("/csrf")
    public ResponseEntity<CsrfResponse> csrf(CsrfToken csrfToken) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(new CsrfResponse(csrfToken.getHeaderName(), csrfToken.getToken()));
    }

    @GetMapping("/preferences/digest")
    public DigestPreference digest(Principal principal) {
        return preferences.getOrDefault(principal.getName(), new DigestPreference(false));
    }

    @PostMapping(value = "/preferences/digest", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Void> saveDigest(
            Principal principal, @RequestBody DigestPreference preference) {
        preferences.put(principal.getName(), preference);
        return ResponseEntity.noContent().build();
    }

    public record CsrfResponse(String headerName, String token) {}

    public record DigestPreference(boolean enabled) {}
}
```

```mermaid
sequenceDiagram
    participant UI as Browser
    participant API as API
    UI->>API: Open login page
    API-->>UI: Return login form
    UI->>API: Submit login form
    API-->>UI: Establish session and redirect
    UI->>API: Follow redirect
    API-->>UI: Confirm sign-in
    UI->>API: Fetch CSRF token from console
    API-->>UI: Return token and header name
    UI->>API: Save digest from console
    API-->>UI: Return no content
```

1. **Browser** opens `/login` on **API** as a normal navigation. **API** returns Spring Security’s generated login form, including a hidden CSRF field for the form submission.
2. **Browser** submits the login form, including that field. **API** authenticates the user, establishes the authenticated session, and redirects to `/session-ready`.
3. **Browser** follows the redirect. **API** confirms sign-in so you know when to return to the console.
4. From the console, **Browser** fetches `/csrf` with credentials. **API** returns a token for the signed-in session and the header name the console must use.
5. **Browser** saves the digest using that cookie and token. This arrow represents the actual write, after any required preflight. **API** returns `204 No Content` after updating the preference.

**Key points**
- Put the CORS policy in the security chain that handles the API.
- Allow the exact origins, methods, and request headers the console uses.
- Obtain the API token after login and send it with the session, not instead of the session.

## Under the Hood

### What Spring builds at startup

When Spring creates `browserCors`, `UrlBasedCorsConfigurationSource` records two path patterns and their `CorsConfiguration`. The policy holds allowed origins, methods, and headers. It is shared configuration, not a per-user data structure. There is no lookup of logged-in users to decide whether `https://console.example.test` is an allowed origin.

Calling `http.build()` produces a `DefaultSecurityFilterChain`. `CorsConfigurer` adds Spring Framework’s `CorsFilter` using the source you supplied. `CsrfConfigurer` adds Spring Security’s `CsrfFilter` with a token repository and a request handler. The repository is where Spring obtains the expected token; the handler exposes a token to the application and resolves a token submitted by the client. The default repository here is `HttpSessionCsrfTokenRepository`, and the default handler is `XorCsrfTokenRequestAttributeHandler`.

The security filter order puts `CorsFilter` before `CsrfFilter` and before `AuthorizationFilter`. That placement matters more than the order in which the calls appear in your Java configuration. A valid preflight must be able to finish before Spring asks whether the caller may use the authenticated endpoint.

### What happens on the request thread

For this synchronous servlet example, each HTTP request runs on a servlet container request thread. The `OPTIONS` and `POST` are separate requests and need not run on the same thread. Spring shares the filter instances between requests, passes per-request state through the servlet request and response, and uses the HTTP session to carry state between requests.

```mermaid
sequenceDiagram
    participant UA as Browser
    participant FC as Security chain
    participant CO as CORS filter
    participant CS as CSRF filter
    participant MVC as MVC controller
    UA->>FC: Send OPTIONS for digest
    FC->>CO: Run CORS filter
    CO-->>FC: Set allow headers and stop
    FC-->>UA: Return preflight response
    UA->>FC: Send POST with cookie and token
    FC->>CO: Run CORS filter
    CO->>CS: Continue with CORS headers set
    CS->>FC: Continue after token match
    FC->>MVC: Dispatch after authorization
    MVC-->>FC: Set status to 204
    FC-->>UA: Return response with CORS headers
```

1. **Browser** sends `OPTIONS /preferences/digest` to **Security chain**. The request names the caller’s origin, the intended `POST` method, and the intended headers. It does not contain the session cookie or token value.
2. **Security chain** runs **CORS filter**, which finds the policy for `/preferences/digest`. The filter sets the allow headers and stops the filter chain for this preflight. Neither **CSRF filter** nor **MVC controller** runs. **Security chain** returns the preflight response to **Browser**, which checks that it covers the intended request.
3. **Browser** sends the actual `POST`, this time with the session cookie and token. **Security chain** runs **CORS filter** again. For this allowed actual request, the filter sets the CORS response headers but continues to **CSRF filter**.
4. **CSRF filter** checks the token and hands control back to the remaining **Security chain** filters on a match. Authorization must still pass before control reaches **MVC controller**.
5. **MVC controller** writes the preference and sets status `204`. The call returns through **Security chain** to **Browser** with the CORS headers still on the response.

At the servlet boundary, `DelegatingFilterProxy` delegates to Spring Security’s `FilterChainProxy`. The latter picks the first matching `SecurityFilterChain` and invokes its filters. `SecurityContextHolderFilter` is earlier than `CorsFilter` and makes the security context available for deferred loading. That does not mean a preflight must establish a user identity: it can finish without reaching authorization.

`CorsFilter.doFilterInternal` gets the path-specific configuration from `UrlBasedCorsConfigurationSource` and calls `DefaultCorsProcessor.processRequest`. The processor uses the origin, method, and requested headers to build its answer. For an accepted preflight it writes headers such as `Access-Control-Allow-Origin` and `Access-Control-Allow-Methods`. The response also varies by `Origin`, `Access-Control-Request-Method`, and `Access-Control-Request-Headers`, which matters if an intermediary caches responses. The browser checks that every requested header it needs is allowed. `allowedHeaders` is not a general-purpose request-header firewall.

The sequence leaves out the earlier `GET /csrf`, where the token was obtained. On that request, `CsrfFilter` asks `HttpSessionCsrfTokenRepository` for a `DeferredCsrfToken`, a handle that loads or generates the token only when needed. It gives the request handler access to that handle. A normal safe-method request that never reads the token need not create one. But Spring Security’s `CsrfTokenArgumentResolver`, which Spring Security registers with Spring MVC, takes the exposed token from the request, and the controller’s `getToken()` call needs its value. If no token exists, the repository generates and saves one in the session.

The value returned by `/csrf` is a **masked token**. The handler combines the raw token with fresh random bytes and encodes both parts. Masking changes the value shown in responses without changing the expected value stored in the session. This reduces the risk of leaking a repeated secret through measurements of compressed response sizes. A different masked value from another `GET /csrf` does not, by itself, invalidate the first one.

On `POST`, the default CSRF matcher requires a check. `CsrfFilter` obtains the expected session token. The request handler reads the submitted value from the token header or form parameter and decodes the mask. `CsrfFilter` compares the recovered value with the expected value using a constant-time comparison. If the value is missing or wrong, its access-denied handler returns `403` without invoking the controller. If the value matches, `AuthorizationFilter` still checks the access rule, and `DispatcherServlet` routes the request to the MVC controller only if the chain lets it through.

### See It Yourself

Add these log levels to `application.yml` for local inspection:

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
    org.springframework.web.cors.DefaultCorsProcessor: DEBUG
```

Send the probe without a cookie. This isolates what the server returns; `curl` does not enforce browser CORS rules.

```bash
curl -i -X OPTIONS 'https://api.example.test/preferences/digest' \
  -H 'Origin: https://console.example.test' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-csrf-token'
```

Look for the exact console origin, `Access-Control-Allow-Credentials: true`, permission for `POST`, and both requested headers. Set breakpoints in `DefaultCorsProcessor.processRequest` and `CsrfFilter.doFilterInternal`. The probe reaches the first but not the second. A permitted `POST` reaches both; removing its token changes the result at the second breakpoint, not the first.

**Key points**
- Spring builds the policy and filter list once; each request gets its own policy decision.
- An accepted preflight ends in `CorsFilter`, before the CSRF and endpoint authorization checks.
- The session holds the expected token; the client sends a masked representation of it.

## Operating the Policy in Production

The most tempting CORS shortcut is also invalid for this design: allow `*` while allowing credentials. Spring’s `CorsConfiguration` rejects that combination when it validates the policy. This standalone example demonstrates the mistake without registering it in the application.

```java
package com.example.browserpolicy;

import java.util.List;

import org.springframework.web.cors.CorsConfiguration;

public final class WrongBrowserCorsPolicy {

    private WrongBrowserCorsPolicy() {
    }

    public static void demonstrate() {
        var policy = new CorsConfiguration();
        policy.setAllowedOrigins(List.of("*")); // Wrong with credentialed requests.
        policy.setAllowCredentials(true);
        policy.validateAllowCredentials(); // Throws IllegalArgumentException.
    }
}
```

The fix is the exact origin in `BrowserSecurity`, not a pattern that accepts any caller and reflects its origin. With credentials enabled, adding an origin gives scripts served from that origin the opportunity to read session-specific responses. Treat that change as a trust decision.

On the client, check credentials and the token separately. This console code omits both, even if the user is signed in on the API host:

```javascript
async function wrongSaveDigest() {
  return fetch("https://api.example.test/preferences/digest", {
    method: "POST",
    credentials: "same-origin", // Wrong: the API is a different origin.
    headers: { "Content-Type": "application/json" }, // Missing the CSRF header.
    body: JSON.stringify({ enabled: true }),
  });
}
```

After signing in on the API host, run the correct version from the console page. The token `GET` includes credentials, too: otherwise, the API cannot issue a token for the signed-in session.

```javascript
async function saveDigest(enabled) {
  const api = "https://api.example.test";
  const issued = await fetch(`${api}/csrf`, {
    credentials: "include", // Use the API session for token issuance.
    cache: "no-store",
  });
  if (!issued.ok) throw new Error(`Token request failed: ${issued.status}`);

  const { headerName, token } = await issued.json();
  const saved = await fetch(`${api}/preferences/digest`, {
    method: "POST",
    credentials: "include", // Send the same session with the write.
    headers: {
      "Content-Type": "application/json",
      [headerName]: token, // Explicit value, separate from the cookie.
    },
    body: JSON.stringify({ enabled }),
  });
  if (saved.status !== 204) throw new Error(`Save failed: ${saved.status}`);
}

await saveDigest(true);
```

The example fetches a token on every save for clarity. A client that makes frequent writes can keep it in memory for the active session. Spring Security clears the old token as part of successful authentication and logout; reacquire it after signing in again. Session expiry also invalidates the pairing. Do not retry every failed write automatically: if the request reached the server but the response was lost or blocked, some kinds of write may already have taken effect.

```mermaid
flowchart TD
    Fail["Save flow fails"] --> Token{"Did GET /csrf return usable token JSON?"}
    Token -->|No| Login["Check session, login redirect, and token response"]
    Token -->|Yes| Sent{"Did POST reach the API?"}
    Sent -->|No| Probe["Check whether a preflight blocked the POST"]
    Sent -->|Yes| Status{"Did the API return 403?"}
    Status -->|Yes| Reject["Identify the rejecting filter"]
    Status -->|No| Check["Check the POST status and response headers"]
```

1. Start in the browser’s Network panel and correlate requests with API or gateway logs. First check whether `GET /csrf` returned usable token JSON. An unauthenticated token request can redirect to `/login`, which has no CORS grant.
2. If token retrieval succeeded, ask whether the `POST` reached the API. If it did not, check for a failed preflight. If an `OPTIONS` request was sent, verify that the gateway forwarded it and that the response permitted the origin, method, and requested headers.
3. If the API received the `POST` and returned `403`, identify the rejecting filter. Check for an origin rejection, a missing cookie or invalid token, or a later authorization denial. Do not log cookie or token values.
4. Otherwise, inspect the actual `POST` status and response headers. The write may have succeeded even if a gateway stripped its CORS headers and the browser blocked access to the response.

`credentials: "include"` does not override cookie rules. The lesson works across two same-site HTTPS origins. A console on a different site may lose access to the API cookie because of `SameSite` or browser restrictions on third-party cookies. Even `SameSite=None; Secure` does not override those restrictions. If you own both deployments, serving the API under the console’s origin through a reverse proxy can remove the CORS requirement without removing the need for CSRF protection.

Under load, a preflight cache miss costs another network round trip and another request through the gateway and API ingress. The configured `600` seconds lets the browser cache successful preflight permissions, subject to browser limits. That cache is not an authorization cache, and the API still checks each actual request. Preserve the CORS `Vary` headers if an intermediary caches responses, and never share the token response across users.

With multiple replicas, check where the session lives. If replica A issues a token and replica B cannot load that session, the write can fail even though the browser sent exactly the right cookie and header. Use shared session storage or deliberately route a session to one replica, accepting that a replica failure can then end the session. The demo preference map is also local to one process; shared sessions do not make that map durable or shared.

**Key points**
- An origin allowed to read credentialed responses is an origin you trust with that data.
- Debug preflight failure, cookie delivery, and token rejection as separate events.
- Budget for extra round trips and make session state reachable across the replicas that serve it.

## What CORS and CSRF Configuration Is NOT

### Not authentication or authorization

Authentication identifies the caller. Authorization determines what that caller may do. An `Origin` header does neither: browsers apply rules to it, but a non-browser client can send its own header. In this API, the session identifies the learner and the controller updates that learner’s record. A successful preflight says nothing about which learner is signed in.

### Not two ways to enforce the same rule

A CORS rule does not replace a CSRF check. Some browser requests, including ordinary form submissions, can reach a server without any preflight. Preventing the initiating page from reading the response does not undo a change the server already made. Keep `GET` for reads; moving a write to `GET` would bypass the default CSRF method check rather than solve the problem.

A CSRF token does not protect against malicious script already running on a trusted origin. Such a script can often make the same calls and read the same token as the legitimate console. That is why trusting an origin includes trusting the scripts it serves.

### Not required in the same form for every API

A **bearer token** is a secret that grants access to whoever presents it. If a separate API accepts only a bearer token explicitly supplied in `Authorization` and never authenticates from cookies or other credentials a browser attaches automatically, the session-based CSRF design does not address that API’s credential model. Verify that boundary before changing its CSRF policy. A token stored in a cookie and accepted from that cookie is not the same as an explicitly attached header.

```mermaid
flowchart TD
    Model["Review the endpoint"] --> Cred{"Browser attaches accepted credentials?"}
    Cred -->|Yes| Keep["Keep CSRF protection"]
    Cred -->|No| Review["Review the explicit credential model"]
    Model --> Cross{"Browser needs cross-origin access?"}
    Cross -->|Yes| Cors["Configure a narrow CORS grant"]
    Cross -->|No| None["No CORS grant needed"]
```

1. **Review the endpoint** starts two independent decisions. At **Browser attaches accepted credentials?**, check what the server actually accepts, not just how one client happens to call it.
2. If yes, **Keep CSRF protection** for browser writes. If no, **Review the explicit credential model** before changing CSRF settings; check that the endpoint has no automatic-credential fallback.
3. Separately ask **Browser needs cross-origin access?** If yes, **Configure a narrow CORS grant** for the callers that need it. If no, **No CORS grant needed** means you leave the browser’s default cross-origin restrictions in place.

**Key points**
- Origin checks do not identify a user or give that user permission.
- Safe methods must not mutate state, and a blocked read is not a blocked write.
- Pick the CSRF policy from the credential model and the CORS policy from the browser access requirement.

## Putting It All Together

Test the two decisions independently. A successful authenticated `POST` is not proof that a browser can get through preflight. A successful anonymous preflight is not proof that a write requires the token. Give each decision a test that fails if you accidentally remove its filter or broaden its policy.

```mermaid
flowchart TD
    Tests["Verify the browser policy"] --> Allow["Console preflight succeeds"]
    Tests --> Deny["Unlisted origin is rejected"]
    Tests --> Token["Session write requires its token"]
    Tests --> Browser["Real browser sends the cookie"]
```

1. **Verify the browser policy** starts with independent checks so a failure tells you which rule changed.
2. **Console preflight succeeds** sends an anonymous probe and checks the returned allow headers, not just the status.
3. **Unlisted origin is rejected** sends the same probe with another origin and checks that it receives no origin grant.
4. **Session write requires its token** checks rejection without a token, then sends the token issued for the same session and checks that the write succeeds.
5. **Real browser sends the cookie** verifies what server-side tests cannot: HTTPS navigation, cookie delivery across the two origins, and browser enforcement of the preflight response.

`MockMvcTester` sends requests through Spring MVC and the configured filters without opening an HTTP port. The token test supplies a mock authenticated user but obtains the actual CSRF token from the application; it does not inject a synthetic token into the write.

```java
package com.example.browserpolicy;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.web.servlet.assertj.MockMvcTester;
import tools.jackson.databind.json.JsonMapper;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(properties = "spring.security.user.password=local-test-password")
@AutoConfigureMockMvc
class BrowserPolicyTest {

    private static final String CONSOLE = "https://console.example.test";
    private static final String DIGEST = "/preferences/digest";
    private static final String ENABLE_DIGEST = "{\"enabled\":true}";

    private final MockMvcTester mvc;

    @Autowired
    BrowserPolicyTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void allowsConsolePreflightWithoutSession() {
        var response = preflight(CONSOLE);

        assertThat(response.getStatus()).isEqualTo(200);
        assertThat(response.getHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_ORIGIN))
                .isEqualTo(CONSOLE);
        assertThat(response.getHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_CREDENTIALS))
                .isEqualTo("true");
        assertThat(response.getHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_METHODS))
                .contains("POST");
        assertThat(response.getHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_HEADERS))
                .contains("content-type", "x-csrf-token");
    }

    @Test
    void rejectsUnlistedOrigin() {
        var response = preflight("https://other.example.test");

        assertThat(response.getStatus()).isEqualTo(403);
        assertThat(response.getHeader(HttpHeaders.ACCESS_CONTROL_ALLOW_ORIGIN)).isNull();
    }

    @Test
    @WithMockUser(username = "digest-test")
    void acceptsWriteOnlyWithIssuedToken() throws Exception {
        var session = new MockHttpSession();
        var issued = mvc.get().uri("/csrf").session(session)
                .header(HttpHeaders.ORIGIN, CONSOLE)
                .exchange().getResponse();
        assertThat(issued.getStatus()).isEqualTo(200);

        var token = JsonMapper.builder().build()
                .readValue(issued.getContentAsString(), BrowserApi.CsrfResponse.class);

        var rejected = mvc.post().uri(DIGEST).session(session)
                .header(HttpHeaders.ORIGIN, CONSOLE)
                .contentType(MediaType.APPLICATION_JSON)
                .content(ENABLE_DIGEST)
                .exchange().getResponse();
        assertThat(rejected.getStatus()).isEqualTo(403);

        var accepted = mvc.post().uri(DIGEST).session(session)
                .header(HttpHeaders.ORIGIN, CONSOLE)
                .header(token.headerName(), token.token())
                .contentType(MediaType.APPLICATION_JSON)
                .content(ENABLE_DIGEST)
                .exchange().getResponse();
        assertThat(accepted.getStatus()).isEqualTo(204);
    }

    private MockHttpServletResponse preflight(String origin) {
        return mvc.options().uri(DIGEST)
                .header(HttpHeaders.ORIGIN, origin)
                .header(HttpHeaders.ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(HttpHeaders.ACCESS_CONTROL_REQUEST_HEADERS, "content-type,x-csrf-token")
                .exchange().getResponse();
    }
}
```

Run `mvn test`, then do the browser check separately. Sign in at `https://api.example.test/login`, return to the console origin, and run `saveDigest(true)`. In a fresh browser session, expect the token `GET`, the digest preflight, and then the `POST`. Read `/preferences/digest` from the console with `credentials: "include"` to verify the stored result. If the network trace looks different, locate the missing or rejected request before changing the security configuration.

**Key points**
- Test an allowed preflight, a denied origin, and both sides of the token check.
- Verify real cookie behavior with a browser; MockMvc does not implement browser cookie or CORS rules.
- Diagnose the failed decision before broadening the CORS policy or weakening the CSRF check.
