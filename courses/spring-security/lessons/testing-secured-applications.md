# Testing Secured Applications

At 9 a.m., the orders team deploys a change to its approval endpoint. The tests are green, yet an employee can approve an order assigned to someone else. The tests proved that the controller calls the approval service. They never proved that the caller owns the order.

The first check to test is authentication: establishing who made the request. The client sends a bearer token, a credential presented in the `Authorization` header. The application must verify that credential before it trusts the identity inside it.

The second missing check is authorization: deciding what that identity may do. Alice has permission to approve orders, but that permission does not make her the owner of Bob’s order. Both checks need to pass before the application changes anything.

The next deployment has three kinds of evidence. A fast web test shows that a caller without approval permission cannot reach the controller. A service test shows that the permission check still runs without a web request. A test with a signed token shows that the application verifies the credential, reads the right identity, and leaves another caller’s order untouched.

**A security test is an executable check that a caller, presenting a particular credential or identity at a particular boundary, can perform only the actions the application permits.**

## Choose the Boundary

A boundary is the point where your test enters the application. Enter at the controller and you skip the servlet filters, which inspect an HTTP request before the controller gets it. Enter through the filters with an identity supplied by the test and you can check the permission rules, but you still have not proved that a real credential establishes that identity.

For this lesson, `POST /api/orders/42/approve` accepts a signed JSON Web Token, or JWT. Its *claims* are named values inside the token. The `sub` claim identifies the caller, and the `scope` claim lists permissions granted by the issuer. Spring Security turns `orders.approve` into the authority `SCOPE_orders.approve`, a permission name the application can check. The order store separately checks whether the subject owns the order.

```mermaid
flowchart LR
    A["Signed bearer token"] --> B["Credential verification"]
    B --> C["HTTP permission check"]
    D["Supplied test identity"] --> C
    C --> E["Service permission check"]
    F["Direct call to service bean"] --> E
    E --> G["Ownership check and update"]
```

1. **Signed bearer token** enters **Credential verification**, where the application verifies the signature and checks the token’s claims before using its identity.
2. **Credential verification** sends the resulting identity and permissions to **HTTP permission check**. In a faster web test, **Supplied test identity** enters at that same check without proving anything about the credential.
3. **HTTP permission check** lets an authorized request reach **Service permission check** through the controller. **Direct call to service bean** reaches the service check without HTTP, so you can test that check independently.
4. **Service permission check** allows the operation to reach **Ownership check and update**. The store checks the caller against the order’s owner as part of the same operation that changes the order.

Use Boot dependency management with `spring-boot-starter-webmvc` and `spring-boot-starter-security-oauth2-resource-server`. For tests, add `spring-boot-starter-webmvc-test` and `org.springframework.security:spring-security-test` in test scope. Put each Java type in the file named after it.

```java
package com.example.ordersecurity;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderSecurityApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrderSecurityApplication.class, args);
    }
}
```

A `SecurityFilterChain` pairs a request matcher with an ordered list of security filters. This application uses one chain for every request. It requires the approval authority on the one supported route and denies everything else. It does not use an HTTP session to recover a caller’s identity. Cross-site request forgery, or CSRF, is when another site causes the browser to send a request with credentials the browser attaches automatically. This chain disables CSRF protection because it accepts only an explicitly supplied bearer token, not a browser login cookie. That decision belongs to this chain, not to every JSON API.

```java
package com.example.ordersecurity;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration(proxyBeanMethods = false)
@EnableWebSecurity
public class OrderHttpSecurity {
    @Bean
    SecurityFilterChain ordersChain(HttpSecurity http) throws Exception {
        return http
                .sessionManagement(session -> session
                        .sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .csrf(AbstractHttpConfigurer::disable) // This chain accepts header credentials only.
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers(HttpMethod.POST, "/api/orders/{id}/approve")
                        .hasAuthority("SCOPE_orders.approve")
                        .anyRequest().denyAll())
                .oauth2ResourceServer(resource -> resource.jwt(Customizer.withDefaults()))
                .build();
    }
}
```

The issuer is the system that issues the token. The audience identifies the API the token is meant for. A JSON Web Key Set, or JWKS, publishes the verification keys. Set all three in `src/main/resources/application.yml`; replace the example URLs for deployment. Giving the application the key-set URL directly does not remove issuer validation.

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: https://identity.example.com
          jwk-set-uri: https://identity.example.com/oauth2/jwks
          audiences:
            - orders-api
```

The controller takes the order ID from the URL. It does not take the caller’s identity from the request body, query string, or another caller-controlled field.

```java
package com.example.ordersecurity;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderApprovalController {
    private final OrderApprovalService approvals;

    public OrderApprovalController(OrderApprovalService approvals) {
        this.approvals = approvals;
    }

    @PostMapping("/api/orders/{id}/approve")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void approve(@PathVariable("id") long orderId) {
        approvals.approve(orderId);
    }
}
```

Method security means Spring checks permission when a caller invokes a managed bean’s method. Enable it separately from HTTP security. The service repeats the approval permission check because a caller can reach the service without going through the controller. It reads the name from the security context, the holder for the current authenticated identity and its permissions.

```java
package com.example.ordersecurity;

import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;

@Configuration(proxyBeanMethods = false)
@EnableMethodSecurity
public class OrderMethodSecurity {
}
```

```java
package com.example.ordersecurity;

import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.stereotype.Service;

@Service
public class OrderApprovalService {
    private final OrderStore orders;

    public OrderApprovalService(OrderStore orders) {
        this.orders = orders;
    }

    @PreAuthorize("hasAuthority('SCOPE_orders.approve')")
    public void approve(long orderId) {
        var caller = SecurityContextHolder.getContext().getAuthentication();
        if (!orders.approveOwnedOrder(orderId, caller.getName())) {
            throw new AccessDeniedException("Order not available");
        }
    }
}
```

The example store uses a concurrent map so the ownership comparison and update happen atomically for one order. It intentionally gives the same denial for a missing order and an order owned by someone else. It is not durable storage. In a database, put the owner condition in the update itself rather than trusting a separate read followed by an unconditional write.

```java
package com.example.ordersecurity;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import org.springframework.stereotype.Component;

@Component
public class OrderStore {
    private final ConcurrentMap<Long, OrderState> orders = new ConcurrentHashMap<>(
            Map.of(42L, new OrderState("alice", false),
                   43L, new OrderState("alice", false)));

    public boolean approveOwnedOrder(long orderId, String subject) {
        var order = orders.computeIfPresent(orderId, (key, current) ->
                current.owner().equals(subject)
                        ? new OrderState(current.owner(), true)
                        : current);
        return order != null && order.owner().equals(subject);
    }

    public boolean isApproved(long orderId) {
        var order = orders.get(orderId);
        return order != null && order.approved();
    }

    private record OrderState(String owner, boolean approved) {}
}
```

**Key points**
- Choose a test entry point based on what you need to prove.
- Credential verification, permission checks, and ownership checks answer different questions.
- Keep the ownership check and the state change in the same operation.

## Test the HTTP and Method Boundaries

A direct controller test is useful for controller logic. It is the wrong test for the claim “an anonymous request cannot approve an order.” You can call a Java method without a request, without a token, and without running a single security filter.

```java
package com.example.ordersecurity;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;

import org.junit.jupiter.api.Test;

class DirectControllerCallTests {
    @Test
    void callsTheServiceButProvesNothingAboutHttpAccess() {
        var approvals = mock(OrderApprovalService.class);
        new OrderApprovalController(approvals).approve(42L); // No HTTP request or filters.
        verify(approvals).approve(42L);
    }
}
```

Use a test slice, a Spring test context that loads only the components needed for a particular layer. `@WebMvcTest` loads web infrastructure, and `@Import` explicitly brings in the application’s HTTP rules. `MockMvcTester` sends a simulated servlet request through that setup without opening a server port. Replace the service with a Mockito test double so you can tell whether a request crossed the controller boundary.

```mermaid
flowchart TD
    A["Approval request"] --> B["Approval authority present"]
    B -->|"No identity"| C["401 and no service call"]
    B -->|"Identity without authority"| D["403 and no service call"]
    B -->|"Identity with authority"| E["204 and service call"]
```

1. **Approval request** enters the real HTTP filter chain, where **Approval authority present** is evaluated using the current identity.
2. With **No identity**, the chain asks for credentials and returns **401 and no service call**. The controller does not run.
3. With **Identity without authority**, the chain returns **403 and no service call**. Authentication is not the missing prerequisite.
4. With **Identity with authority**, the request reaches the controller and the test double, producing **204 and service call**. This result does not prove that the real service would approve the order.

The `jwt()` request post-processor from Spring Security Test supplies a JWT-shaped identity. A request post-processor changes the simulated request before it is sent. Here, the post-processor attaches an identity with exactly the authorities you provide. It does not send a serialized bearer token, derive authorities from claims, or call the decoder.

```java
package com.example.ordersecurity;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.jwt;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

@WebMvcTest(OrderApprovalController.class)
@Import(OrderHttpSecurity.class)
class OrderApprovalMvcTests {
    private final MockMvcTester mvc;

    @MockitoBean
    private OrderApprovalService approvals;

    @MockitoBean
    private JwtDecoder decoder;

    @Autowired
    OrderApprovalMvcTests(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void requiresCredentials() {
        var request = mvc.post().uri("/api/orders/{id}/approve", 42L);

        assertThat(request).hasStatus(HttpStatus.UNAUTHORIZED);
        verifyNoInteractions(approvals);
    }

    @Test
    void deniesAnIdentityWithoutApprovalPermission() {
        var request = mvc.post().uri("/api/orders/{id}/approve", 42L);
        request.with(jwt().authorities(new SimpleGrantedAuthority("SCOPE_orders.read")));

        assertThat(request).hasStatus(HttpStatus.FORBIDDEN);
        verifyNoInteractions(approvals);
    }

    @Test
    void forwardsAnApproverToTheService() {
        var request = mvc.post().uri("/api/orders/{id}/approve", 42L);
        request.with(jwt().jwt(token -> token.subject("alice"))
                .authorities(new SimpleGrantedAuthority("SCOPE_orders.approve")));

        assertThat(request).hasStatus(HttpStatus.NO_CONTENT);
        verify(approvals).approve(42L);
        verifyNoInteractions(decoder); // The test supplied an identity, not credentials.
    }
}
```

Test method security through the Spring-managed service. Spring wraps that service in a proxy, an object that intercepts a call and applies the permission check before invoking the target. Constructing `new OrderApprovalService(...)` skips the proxy. `@WithMockUser` supplies a security context on the test thread; it does not change what a directly constructed Java object does.

```java
package com.example.ordersecurity;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;

@SpringJUnitConfig(classes = {OrderMethodSecurity.class, OrderApprovalService.class})
class OrderApprovalMethodTests {
    private final OrderApprovalService approvals;

    @MockitoBean
    private OrderStore orders;

    @Autowired
    OrderApprovalMethodTests(OrderApprovalService approvals) {
        this.approvals = approvals;
    }

    @Test
    @WithMockUser(username = "alice", authorities = "SCOPE_orders.read")
    void checksPermissionBeforeCallingTheStore() {
        assertThatThrownBy(() -> approvals.approve(42L))
                .isInstanceOf(AccessDeniedException.class);
        verifyNoInteractions(orders);
    }

    @Test
    @WithMockUser(username = "alice", authorities = "SCOPE_orders.approve")
    void passesTheAuthenticatedNameToTheStore() {
        when(orders.approveOwnedOrder(42L, "alice")).thenReturn(true);

        approvals.approve(42L); // Calls the Spring-managed proxy.

        verify(orders).approveOwnedOrder(42L, "alice");
    }
}
```

Use `authorities` when the exact permission string matters. `@WithMockUser(roles = "ORDERS_APPROVER")` supplies `ROLE_ORDERS_APPROVER`, not `SCOPE_orders.approve`. And even with the right authority, the annotation creates a test user, not an authenticated JWT. This method test deliberately depends on `Authentication.getName()`, not on a particular principal type.

**Key points**
- Import the application’s actual HTTP rules into the web slice.
- Pair denial statuses with evidence that the protected operation did not run.
- Call the Spring-managed proxy when testing method security.

## Under the Hood

At startup, `HttpSecurity.build()` creates the chain configured by `ordersChain`. The resulting `DefaultSecurityFilterChain` holds the request matcher and the ordered filter list. `WebSecurityConfiguration` assembles the configured chains into the security filter infrastructure. In a running servlet application, `DelegatingFilterProxy` connects the container’s filter pipeline to the Spring bean named `springSecurityFilterChain`. In the web tests, Boot configures MockMvc with the application filters instead of starting a servlet container.

Method-security setup is also startup work. `@EnableMethodSecurity` registers the infrastructure for `@PreAuthorize`. Spring creates a proxy for the approval service when it builds that bean. It does not evaluate Alice’s permission at that point; the identity and arguments exist only when somebody calls the method.

```mermaid
sequenceDiagram
    participant Test as MockMvc
    participant Proxy as FilterChainProxy
    participant Bearer as BearerTokenAuthenticationFilter
    participant Manager as ProviderManager
    participant Provider as JwtAuthenticationProvider
    participant Rest as Remaining selected filters
    participant App as MVC and service
    Test->>Proxy: Submit mock request
    Proxy->>Bearer: Reach bearer filter after context setup
    alt Bearer token extracted
        Bearer->>Manager: Authenticate BearerTokenAuthenticationToken
        Manager->>Provider: Delegate JWT authentication
        Provider-->>Manager: Return authentication or throw
        Manager-->>Bearer: Return authentication or throw
    else No bearer token
        Note over Bearer: No token to decode
    end
    opt Bearer processing did not fail
        Bearer->>Rest: Invoke the filter-chain continuation
        opt HTTP permission granted
            Rest->>App: Dispatch to controller
            App-->>Rest: Return or throw
        end
    end
    Proxy-->>Test: Complete mock response
```

1. **MockMvc** builds the simulated servlet request and submits it to **FilterChainProxy**. If the test used `jwt()`, the post-processor has already associated a security context with the mock request.
2. **FilterChainProxy** selects the first matching chain and runs its filters in order. Before **Bearer filter**, `SecurityContextHolderFilter` makes the request’s security context available through deferred loading.
3. If `BearerTokenAuthenticationFilter` extracts a bearer token, it calls `ProviderManager`, which delegates to `JwtAuthenticationProvider`. The provider returns an authenticated identity or reports a failure. A malformed bearer header can fail during extraction, before the manager is called. If no bearer token is found and extraction did not fail, the request continues with the supplied test identity, if any.
4. If bearer processing does not fail, `BearerTokenAuthenticationFilter` invokes the continuation of the selected chain. The remaining filters apply the HTTP permission check without reentering `FilterChainProxy`.
5. If the HTTP check passes, the chain dispatches to **MVC and service**. The controller calls the service proxy. The service either approves the order or denies the operation. If the HTTP check fails, dispatch never happens.
6. The status produced by the application or security filters becomes the mock response returned to **MockMvc**. The request’s thread-bound context is cleared as the filters unwind.

The bearer path starts in `BearerTokenAuthenticationFilter`. It takes the token text from the request and passes a `BearerTokenAuthenticationToken` to an `AuthenticationManager`. In this configuration, a `ProviderManager` delegates to `JwtAuthenticationProvider`. The provider calls `JwtDecoder.decode`. The Boot-configured `NimbusJwtDecoder` verifies the token using the trusted key source and runs the configured claim validators. Only after successful decoding does the provider convert claims into an authenticated `JwtAuthenticationToken`. The default conversion reads scopes from `scope` or `scp` and prefixes the resulting authorities with `SCOPE_`. The authenticated name normally comes from `sub`.

Neither `jwt()` nor `@WithMockUser` enters that decoder path. The request post-processor supplies a context that the security test integration makes visible to the filters. For a method test, `WithSecurityContextTestExecutionListener` prepares the context before the test method and clears it afterward. `SecurityContextHolder` uses thread-local storage by default. A synchronous MockMvc call runs on the calling thread, but an HTTP request sent to a server with its own port runs on a server thread. Setting a mock user on the JUnit thread does not authenticate that network request.

Farther down the chain, `AuthorizationFilter` checks the request against the rules from `authorizeHttpRequests`. `ExceptionTranslationFilter` wraps the downstream work. If a request needs authentication, it invokes an authentication entry point, the component that starts or requests authentication. Here that means a `401` bearer challenge. An authenticated caller who lacks permission gets `403` from the access-denied handler. An invalid bearer credential can also produce `401`, but earlier: `BearerTokenAuthenticationFilter` handles the authentication failure before the request reaches authorization.

After authorization, `DispatcherServlet` dispatches to the controller and MVC resolves the path argument. The controller calls the service proxy, where `AuthorizationManagerBeforeMethodInterceptor` delegates the `@PreAuthorize` decision to `PreAuthorizeAuthorizationManager`. A rejection stops the call before the target method runs. If the target runs and the store rejects ownership, the service throws `AccessDeniedException`. In this application no MVC exception handler consumes it, so it propagates back up to `ExceptionTranslationFilter`, which invokes the access-denied handler and produces `403`.

### See It Yourself

Temporarily add this to your test logging configuration:

```yaml
logging:
  level:
    org.springframework.security: TRACE
```

Set breakpoints in `FilterChainProxy.doFilter`, `JwtAuthenticationProvider.authenticate`, and `AuthorizationManagerBeforeMethodInterceptor.invoke`. Run the MVC slice first. Its authorized request crosses the filters but does not enter `JwtAuthenticationProvider` or the real service proxy. Then run the signed-token test in the next section. A valid token reaches the provider and, if the HTTP permission passes, the interceptor. An invalid signature stops before the interceptor. Turn the trace logging back down after debugging; do not add logging that prints bearer tokens.

**Key points**
- Startup builds chains and proxies; requests supply identities and trigger decisions.
- `jwt()` tests the use of a JWT-shaped identity, not the creation of one from token text.
- The same `401` can mean missing credentials or credentials that failed verification.

## Verify Real Credentials

A signed-token integration test should send a serialized token in the `Authorization` header and leave the application’s decoder in place. Generate a key pair for the test and serve only its public key from a local endpoint. A key pair gives the fixture a private key for signing and gives the application a public key for verification. The test changes only where the application gets its public keys; the configured issuer and audience checks stay in effect.

```mermaid
flowchart TD
    A["Bearer request"] --> B["Signature and claim checks"]
    B -->|"Invalid credential"| C["401 and unchanged order"]
    B -->|"Valid credential"| D["Permission and ownership checks"]
    D -->|"Either check denies"| E["403 and unchanged order"]
    D -->|"Both checks allow"| F["204 and approved order"]
```

1. **Bearer request** carries token text to **Signature and claim checks**. The normal decoder uses the local public key and the application’s expected claims.
2. **Invalid credential** produces **401 and unchanged order**. The request has not established an identity that can reach the protected operation.
3. **Valid credential** reaches **Permission and ownership checks**. A valid signature proves neither approval permission nor ownership.
4. **Either check denies** gives **403 and unchanged order**. For the wrong scope, denial happens at the HTTP boundary. For the wrong owner, it happens in the service.
5. **Both checks allow** gives **204 and approved order**. The store assertion proves that the successful response corresponds to a real change.

This test loads the full application with MockMvc and starts only a loopback HTTP server for the key set. The key published by the fixture and the untrusted signing key share a key ID, the token header’s key selector. That makes the bad-signature case test verification against the selected public key rather than merely rejection of an unknown key ID. Valid approvals use order `42`; denials use order `43`, so the success case cannot account for a changed denial fixture.

```java
package com.example.ordersecurity;

import static org.assertj.core.api.Assertions.assertThat;

import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.RSAKey;
import com.nimbusds.jose.jwk.source.ImmutableJWKSet;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.KeyPairGenerator;
import java.security.NoSuchAlgorithmException;
import java.security.interfaces.RSAPrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.time.Instant;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.security.oauth2.jose.jws.SignatureAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.MOCK)
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class OrderBearerTokenTests {
    private static final String ISSUER = "https://identity.example.com";
    private static final String AUDIENCE = "orders-api";
    private static final String APPROVE = "orders.approve";
    private static final String KEY_ID = "orders-test";
    private static final RSAKey TRUSTED = signingKey();
    private static final RSAKey UNTRUSTED = signingKey();
    private static final HttpServer KEYS = startKeyServer();

    private final MockMvcTester mvc;
    private final OrderStore orders;

    @Autowired
    OrderBearerTokenTests(MockMvcTester mvc, OrderStore orders) {
        this.mvc = mvc;
        this.orders = orders;
    }

    @DynamicPropertySource
    static void keySetLocation(DynamicPropertyRegistry properties) {
        properties.add("spring.security.oauth2.resourceserver.jwt.jwk-set-uri",
                () -> "http://127.0.0.1:" + KEYS.getAddress().getPort() + "/jwks");
    }

    @AfterAll
    static void stopKeyServer() {
        KEYS.stop(0);
    }

    @Test
    void approvesAnOrderWithAValidTokenForItsOwner() {
        assertThat(orders.isApproved(42L)).isFalse();
        var token = token(TRUSTED, ISSUER, AUDIENCE, "alice", APPROVE,
                Instant.now().plusSeconds(300));

        assertApprovalStatus(42L, token, HttpStatus.NO_CONTENT);

        assertThat(orders.isApproved(42L)).isTrue();
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("invalidCredentials")
    void rejectsInvalidCredentials(String reason, String token) {
        assertApprovalStatus(43L, token, HttpStatus.UNAUTHORIZED);
        assertThat(orders.isApproved(43L)).as(reason).isFalse();
    }

    static Stream<Arguments> invalidCredentials() {
        var now = Instant.now();
        var expiry = now.plusSeconds(300);
        return Stream.of(
                Arguments.of("wrong signature",
                        token(UNTRUSTED, ISSUER, AUDIENCE, "alice", APPROVE, expiry)),
                Arguments.of("wrong issuer",
                        token(TRUSTED, "https://other.example.com", AUDIENCE,
                                "alice", APPROVE, expiry)),
                Arguments.of("wrong audience",
                        token(TRUSTED, ISSUER, "billing-api", "alice", APPROVE, expiry)),
                Arguments.of("expired",
                        token(TRUSTED, ISSUER, AUDIENCE, "alice", APPROVE,
                                now.minusSeconds(600))));
    }

    @Test
    void deniesAValidTokenWithoutTheApprovalScope() {
        var token = token(TRUSTED, ISSUER, AUDIENCE, "alice", "orders.read",
                Instant.now().plusSeconds(300));

        assertApprovalStatus(43L, token, HttpStatus.FORBIDDEN);

        assertThat(orders.isApproved(43L)).isFalse();
    }

    @Test
    void deniesAnApproverWhoDoesNotOwnTheOrder() {
        var token = token(TRUSTED, ISSUER, AUDIENCE, "bob", APPROVE,
                Instant.now().plusSeconds(300));

        assertApprovalStatus(43L, token, HttpStatus.FORBIDDEN);

        assertThat(orders.isApproved(43L)).isFalse();
    }

    private void assertApprovalStatus(long orderId, String token, HttpStatus status) {
        var request = mvc.post().uri("/api/orders/{id}/approve", orderId);
        request.header(HttpHeaders.AUTHORIZATION, "Bearer " + token); // Runs the decoder.
        assertThat(request).hasStatus(status);
    }

    private static String token(RSAKey key, String issuer, String audience,
                                String subject, String scope, Instant expiry) {
        var encoder = new NimbusJwtEncoder(new ImmutableJWKSet<>(new JWKSet(key)));
        var header = JwsHeader.with(SignatureAlgorithm.RS256).keyId(KEY_ID).build();
        var claims = JwtClaimsSet.builder()
                .issuer(issuer)
                .audience(List.of(audience))
                .subject(subject)
                .claim("scope", scope)
                .issuedAt(expiry.minusSeconds(900))
                .expiresAt(expiry)
                .build();
        return encoder.encode(JwtEncoderParameters.from(header, claims)).getTokenValue();
    }

    private static RSAKey signingKey() {
        try {
            var generator = KeyPairGenerator.getInstance("RSA");
            generator.initialize(2048);
            var pair = generator.generateKeyPair();
            return new RSAKey.Builder((RSAPublicKey) pair.getPublic())
                    .privateKey((RSAPrivateKey) pair.getPrivate())
                    .keyID(KEY_ID)
                    .build();
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException(exception);
        }
    }

    private static HttpServer startKeyServer() {
        try {
            var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            var body = new JWKSet(TRUSTED.toPublicJWK()).toString()
                    .getBytes(StandardCharsets.UTF_8);
            server.createContext("/jwks", exchange -> {
                try {
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(200, body.length);
                    exchange.getResponseBody().write(body);
                } finally {
                    exchange.close();
                }
            });
            server.start();
            return server;
        } catch (IOException exception) {
            throw new IllegalStateException(exception);
        }
    }
}
```

Vary one credential property at a time. A token that has both the wrong signature and the wrong audience can pass a rejection test even if audience validation was accidentally removed. Set the expired token well outside any clock-skew allowance, the tolerance for clocks disagreeing, and use fresh valid tokens. The fixture does not need a live issuer, a checked-in private key, or a shared port.

**Key points**
- Use actual bearer headers to test decoding, claim validation, and scope conversion.
- Keep the expected issuer and audience in application configuration.
- For denied writes, assert both the response and the unchanged state.

## What Security Tests Are NOT

```mermaid
flowchart LR
    A["Local JWT verification"] --> B["Issuer behavior untested"]
    C["Injected browser identity"] --> D["Login behavior untested"]
    E["In-process application test"] --> F["Deployment behavior untested"]
```

1. **Local JWT verification** can prove how the application treats signed credentials. It leaves **Issuer behavior untested**, including what the real issuer puts in a token and how it rotates keys.
2. **Injected browser identity** starts with an authenticated caller. It leaves **Login behavior untested**, including how that identity was established and how a browser retains it.
3. **In-process application test** runs the application without the real inbound network path. It leaves **Deployment behavior untested**, including which headers arrive and what happens when dependencies are slow.

### Not Proof of Token Issuance

The local fixture signs exactly what the test asks it to sign. A real issuer may omit the expected scope, change the audience, or publish a new verification key during rotation. A deployment-facing contract test should request a token for a dedicated test identity and use it against the deployed API. Check that its expected permissions work and that unrelated permissions do not. Keep that test separate from ordinary build tests so an issuer outage does not obscure a regression you could have diagnosed locally.

### Not Proof That Browser Defences Work

If a separate application chain uses a browser login session, keep CSRF protection enabled and test it separately. Begin the test with an authenticated user. Otherwise a denial may only prove that the user did not log in. Then compare a missing token, an invalid token, and a valid one. This example lives in a sibling package and uses its own web context so its browser rules cannot change the bearer application.

```java
package com.example.browsersecurity;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.test.context.support.WithMockUser;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.test.context.ContextConfiguration;
import org.springframework.test.web.servlet.assertj.MockMvcTester;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@WebMvcTest(BrowserCsrfTests.BrowserOrderController.class)
@ContextConfiguration(classes = {
        BrowserCsrfTests.BrowserOrderController.class,
        BrowserCsrfTests.BrowserSecurity.class
})
class BrowserCsrfTests {
    private final MockMvcTester mvc;

    @Autowired
    BrowserCsrfTests(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    @WithMockUser(username = "alice")
    void requiresAValidCsrfTokenEvenFromAnAuthenticatedUser() {
        assertThat(mvc.post().uri("/browser/approve"))
                .hasStatus(HttpStatus.FORBIDDEN);

        var invalid = mvc.post().uri("/browser/approve");
        invalid.with(csrf().useInvalidToken()); // A token is present but must fail.
        assertThat(invalid).hasStatus(HttpStatus.FORBIDDEN);

        var valid = mvc.post().uri("/browser/approve");
        valid.with(csrf());
        assertThat(valid).hasStatus(HttpStatus.NO_CONTENT);
    }

    @RestController
    static class BrowserOrderController {
        @PostMapping("/browser/approve")
        @ResponseStatus(HttpStatus.NO_CONTENT)
        void approve() {}
    }

    @TestConfiguration(proxyBeanMethods = false)
    @EnableWebSecurity
    static class BrowserSecurity {
        @Bean
        SecurityFilterChain browserChain(HttpSecurity http) throws Exception {
            return http
                    .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                    .formLogin(Customizer.withDefaults())
                    .csrf(Customizer.withDefaults())
                    .build();
        }
    }
}
```

This test proves the filter’s acceptance and rejection rules, not that a browser obtained the right token through the real form or preserved the right session. If the form is part of your product, cover that interaction with a browser test that logs in and submits the form normally.

### Not Proof of Deployment Behaviour

MockMvc does not exercise the gateway, network timeouts, or the production data store. A gateway might drop the authorization header. During key rotation, a verifier that needs to fetch keys can face a slow dependency just as traffic rises. If that work blocks servlet request threads, unrelated requests can start waiting too. Test key retrieval failure and recovery separately from your permission matrix; a fixture that always returns the same key immediately cannot tell you how long the application waits under load.

For a write with real consequences, add a persistence test against the actual database. Check the stored result for a permitted update and the unchanged result for a rejected one. If ownership can change concurrently, test that the update remains conditional on ownership. The concurrent map in this lesson proves neither the database query nor its transaction behaviour.

**Key points**
- A locally signed JWT proves verifier behaviour, not issuer behaviour.
- Browser protection tests need an authenticated control request and a valid-token success case.
- Test network, key retrieval, and persistence where those components actually run.

## Putting It All Together

Start with one protected operation and write down its permitted caller, required credential, and expected state change. Then change one condition at a time: remove the credential, remove the permission, change the owner, or invalidate a claim. If a denial test can fail for two reasons, add a passing control or fix the other prerequisite so the result tells you which rule worked.

```mermaid
flowchart LR
    A["Write the approval contract"] --> B["Check HTTP rules in a slice"]
    B --> C["Check the managed service"]
    C --> D["Send a signed bearer token"]
    D --> E["Check the deployed path"]
```

1. **Write the approval contract** names who may approve which order and what must change. It also names what must stay unchanged when the answer is no.
2. **Check HTTP rules in a slice** covers missing identity, missing authority, and authorized dispatch with a small context and no real credential dependency.
3. **Check the managed service** proves that its permission check still applies when a caller bypasses MVC and calls the bean directly.
4. **Send a signed bearer token** checks the real decoder, claims-to-authorities conversion, and ownership decision together, including their effect on state.
5. **Check the deployed path** covers what those tests cannot: the real issuer, gateway, network, and production-like storage.

Keep the narrow tests for failures they diagnose quickly. A `403` in the MVC slice points you toward request rules or the supplied authority. A passing slice and a `401` in the signed-token test point toward credential verification or configuration. A `204` without the expected state change, or a `403` that still changes state, tells you to look at the write boundary rather than tune the status assertion.

**Key points**
- Test the smallest boundary that can prove each rule, then connect the boundaries with a signed request.
- Make denial cases differ from success by one meaningful condition.
- Treat “the protected action did not happen” as part of the security contract.
