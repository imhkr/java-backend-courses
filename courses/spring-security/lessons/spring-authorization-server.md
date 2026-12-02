# Spring Authorization Server

Mira signs in to Checkout and opens her order history. Checkout needs to call the Orders API on her behalf. The first implementation forwards a user ID in a header. That works while Checkout is the only caller, but the Orders API has no way to tell whether another caller invented the ID.

The team replaces the header with a signed access token, a credential the Orders API can verify. Now there's a different question: who decides that Checkout may ask for the token, that Mira approved the request, and that the token is meant for Orders?

The team puts that decision in a dedicated service called an *issuer*. Checkout sends Mira's browser there to sign in and approve access. Checkout's server then exchanges a short-lived authorization code for tokens without putting its own credentials in the browser.

In the first deployment, a restart between approval and token exchange loses the authorization code. A second replica makes the same failure possible without a restart. Fixing it means separating the state that must survive a request from the signing keys that must survive a deployment.

**Spring Authorization Server is the Spring Security implementation of the OAuth 2.0 authorization server and OpenID Connect provider roles, responsible for issuing tokens to registered clients under configured policies.**

## One Issuer, Two Filter Chains

OAuth 2.0 defines how a *client*, such as Checkout, obtains access to a protected service. The service that accepts the access token is the *resource server*, here the Orders API. OpenID Connect, or OIDC, adds a separate *ID token* so Checkout can verify the result of the user's sign-in. An access token is for the API; an ID token is for the client.

```mermaid
flowchart LR
    B["Browser"] -->|Opens| C["Checkout"]
    C -->|Starts redirect| B
    B -->|Signs in and approves| I["Issuer"]
    I -->|Redirects with code| B
    B -->|Delivers code| C
    C -->|Exchanges code| I
    C -->|Calls with access token| O["Orders API"]
    O -->|Fetches public keys| I
```
1. **Browser** opens **Checkout**, which needs delegated access before it can show Mira's orders.
2. **Checkout** starts a redirect in **Browser**. It keeps the original request details on its own server so it can check the response later.
3. **Browser** visits **Issuer**, where Mira signs in and approves the requested access.
4. **Issuer** redirects **Browser** back with an authorization code. The code is a temporary credential for the exchange, not a credential for Orders.
5. **Browser** delivers the code to **Checkout** at its registered callback address.
6. **Checkout** exchanges the code at **Issuer** over a server-to-server connection, authenticating as a client.
7. **Checkout** sends the resulting access token to **Orders API**. The browser does not need either token for this design.
8. **Orders API** fetches public verification keys from **Issuer** as needed. It can cache them instead of asking the issuer to verify every request.

An OAuth client registration is a record of who can request tokens and on what terms. In this lesson, `checkout-web` is a *confidential client*: its server can keep a client secret. Its registration allows the authorization code grant, the refresh token grant, one callback address, and two scopes. A *scope* names access the client can request. `orders.read` is an application permission; `openid` asks for OIDC sign-in.

Two short-lived values protect different parts of the redirect. `state` ties the callback to a request Checkout actually started. Proof Key for Code Exchange, or PKCE, ties code redemption to the party that started the flow. Checkout keeps a random *verifier*, sends only its SHA-256-derived *challenge* in the redirect, and presents the verifier during the exchange. The client secret authenticates Checkout; PKCE binds this particular exchange to its earlier request. Use both.

The issuer has two Spring Security filter chains. A *filter chain* is the ordered set of security filters that processes a matching HTTP request. The first chain handles the authorization server's protocol endpoints. The second handles application requests, including the issuer's `/login` form. That distinction matters: a browser should be redirected to sign in, but a failed token exchange should receive a protocol error, not a login page.

**Key points**
- Checkout authenticates as a client; Mira authenticates as a user.
- An authorization code crosses the browser; the token exchange happens on Checkout's server.
- Use `state` for the callback and PKCE for the code exchange.

## Build the Checkout Issuer

This application runs one issuer on port `9000`. The callback on port `8081` stands in for Checkout. The lesson uses loopback HTTP and disposable credentials so you can see the redirects locally. External deployments need HTTPS and real client onboarding.

```mermaid
flowchart TD
    R["Incoming request"] --> M["Chain selection"]
    M -->|Protocol endpoint| P["Issuer chain"]
    M -->|Other request| L["Login chain"]
    P -->|Browser needs sign-in| B["Redirect to /login"]
    B -->|New request| R
    L -->|GET /login| F["Login form"]
    L -->|POST /login| U["Authenticate user"]
```
1. **Incoming request** reaches **Chain selection**, which checks the configured chains in order.
2. A protocol endpoint matches **Issuer chain**. That chain handles authorization, token exchange, and OIDC endpoints.
3. Other requests match **Login chain**, including `/login`.
4. When a browser needs to sign in, **Issuer chain** returns **Redirect to /login**.
5. The browser follows the redirect as a new **Incoming request**, so chain selection happens again.
6. **Login chain** serves **Login form** for `GET /login` and handles the credentials submitted by that form.

### Application and client registration

Use this `pom.xml`. The authorization server module is part of Spring Security; the Spring Boot parent manages its version.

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
    <artifactId>checkout-issuer</artifactId>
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
            <groupId>org.springframework.security</groupId>
            <artifactId>spring-security-oauth2-authorization-server</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.security</groupId>
            <artifactId>spring-security-oauth2-resource-server</artifactId>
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

Put the settings in `src/main/resources/application.yml`. The issuer identifier is the exact URL clients and APIs expect to see in tokens and discovery documents. Set it explicitly rather than deriving it from the host on each incoming request.

```yaml
server:
  port: 9000
  address: 127.0.0.1
checkout:
  issuer: http://localhost:9000
  client-secret: "${CHECKOUT_CLIENT_SECRET}"
  demo-password: "${CHECKOUT_DEMO_PASSWORD}"
```

```java
package com.example.issuer;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(IssuerProperties.class)
public class IssuerApplication {

    public static void main(String[] args) {
        SpringApplication.run(IssuerApplication.class, args);
    }
}
```

```java
package com.example.issuer;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("checkout")
public record IssuerProperties(String issuer, String clientSecret, String demoPassword) {
}
```

Spring keeps three kinds of authorization server data separate: client registrations, authorizations, and consents. An *authorization* holds the grant's state, including the code and the tokens issued from it. A *consent* records which permissions a user approved for a particular client. Removing one record is not equivalent to removing the other.

```java
package com.example.issuer;

import java.time.Duration;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.security.oauth2.core.AuthorizationGrantType;
import org.springframework.security.oauth2.core.ClientAuthenticationMethod;
import org.springframework.security.oauth2.core.oidc.OidcScopes;
import org.springframework.security.oauth2.server.authorization.InMemoryOAuth2AuthorizationConsentService;
import org.springframework.security.oauth2.server.authorization.InMemoryOAuth2AuthorizationService;
import org.springframework.security.oauth2.server.authorization.OAuth2AuthorizationConsentService;
import org.springframework.security.oauth2.server.authorization.OAuth2AuthorizationService;
import org.springframework.security.oauth2.server.authorization.client.InMemoryRegisteredClientRepository;
import org.springframework.security.oauth2.server.authorization.client.RegisteredClient;
import org.springframework.security.oauth2.server.authorization.client.RegisteredClientRepository;
import org.springframework.security.oauth2.server.authorization.settings.ClientSettings;
import org.springframework.security.oauth2.server.authorization.settings.TokenSettings;
import org.springframework.security.crypto.password.PasswordEncoder;

@Configuration(proxyBeanMethods = false)
@Profile("!jdbc")
public class LabIssuerState {

    @Bean
    RegisteredClientRepository registeredClients(PasswordEncoder encoder, IssuerProperties settings) {
        RegisteredClient checkout = RegisteredClient.withId("checkout-web-registration")
                .clientId("checkout-web")
                .clientSecret(encoder.encode(settings.clientSecret()))
                .clientAuthenticationMethod(ClientAuthenticationMethod.CLIENT_SECRET_BASIC)
                .authorizationGrantType(AuthorizationGrantType.AUTHORIZATION_CODE)
                .authorizationGrantType(AuthorizationGrantType.REFRESH_TOKEN)
                .redirectUri("http://127.0.0.1:8081/callback")
                .scope(OidcScopes.OPENID)
                .scope("orders.read")
                .clientSettings(ClientSettings.builder()
                        .requireProofKey(true)
                        .requireAuthorizationConsent(true)
                        .build())
                .tokenSettings(TokenSettings.builder()
                        .accessTokenTimeToLive(Duration.ofMinutes(5))
                        .refreshTokenTimeToLive(Duration.ofHours(8))
                        .reuseRefreshTokens(false) // A successful refresh replaces the token.
                        .build())
                .build();
        return new InMemoryRegisteredClientRepository(checkout);
    }

    @Bean
    OAuth2AuthorizationService authorizations() {
        return new InMemoryOAuth2AuthorizationService(); // Lab only: codes stay in this JVM.
    }

    @Bean
    OAuth2AuthorizationConsentService consents() {
        return new InMemoryOAuth2AuthorizationConsentService();
    }
}
```

### Endpoints, signing and token audience

A JSON Web Token, or JWT, contains named values called *claims*. The issuer signs the JWT with a private key so a verifier can check it with the corresponding public key. The issuer publishes public keys as a JSON Web Key Set, or JWKS. The JWT header's `kid`, or key identifier, helps the verifier pick the right public key.

```java
package com.example.issuer;

import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.interfaces.RSAPrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.util.UUID;

import com.nimbusds.jose.jwk.RSAKey;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;

@Configuration(proxyBeanMethods = false)
@Profile("!keystore")
public class LabSigningKey {

    @Bean
    RSAKey generateSigningKey() throws GeneralSecurityException {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
        generator.initialize(2048);
        KeyPair keyPair = generator.generateKeyPair(); // Lab only: a restart changes the key.
        return new RSAKey.Builder((RSAPublicKey) keyPair.getPublic())
                .privateKey((RSAPrivateKey) keyPair.getPrivate())
                .keyID(UUID.randomUUID().toString())
                .build();
    }
}
```

The *audience* is the intended recipient of a token. Set the audience on the Orders access token, not on the OIDC ID token. The ID token is still for `checkout-web`. The decoder in this example lets the issuer verify bearer access tokens at its own OIDC UserInfo endpoint, which returns claims about the signed-in user.

```java
package com.example.issuer;

import java.util.List;

import com.nimbusds.jose.JOSEException;
import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.RSAKey;
import com.nimbusds.jose.jwk.source.ImmutableJWKSet;
import com.nimbusds.jose.jwk.source.JWKSource;
import com.nimbusds.jose.proc.SecurityContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.MediaType;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.server.authorization.OAuth2TokenType;
import org.springframework.security.oauth2.server.authorization.settings.AuthorizationServerSettings;
import org.springframework.security.oauth2.server.authorization.token.JwtEncodingContext;
import org.springframework.security.oauth2.server.authorization.token.OAuth2TokenCustomizer;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.LoginUrlAuthenticationEntryPoint;
import org.springframework.security.web.util.matcher.MediaTypeRequestMatcher;

@Configuration(proxyBeanMethods = false)
public class IssuerSecurity {

    @Bean
    @Order(1)
    SecurityFilterChain issuerChain(HttpSecurity http) throws Exception {
        http.oauth2AuthorizationServer(server -> {
                    http.securityMatcher(server.getEndpointsMatcher()); // Leave /login to the next chain.
                    server.oidc(Customizer.withDefaults());
                })
                .authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .exceptionHandling(exceptions -> exceptions.defaultAuthenticationEntryPointFor(
                        new LoginUrlAuthenticationEntryPoint("/login"),
                        new MediaTypeRequestMatcher(MediaType.TEXT_HTML)))
                .oauth2ResourceServer(resource -> resource.jwt(Customizer.withDefaults()));
        return http.build();
    }

    @Bean
    @Order(2)
    SecurityFilterChain loginChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(requests -> requests.anyRequest().authenticated())
                .formLogin(form -> form.permitAll());
        return http.build();
    }

    @Bean
    PasswordEncoder passwordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    UserDetailsService users(PasswordEncoder encoder, IssuerProperties settings) {
        return new InMemoryUserDetailsManager(User.withUsername("mira")
                .password(encoder.encode(settings.demoPassword()))
                .roles("USER")
                .build());
    }

    @Bean
    AuthorizationServerSettings authorizationServerSettings(IssuerProperties settings) {
        return AuthorizationServerSettings.builder().issuer(settings.issuer()).build();
    }

    @Bean
    JWKSource<SecurityContext> jwkSource(RSAKey signingKey) {
        return new ImmutableJWKSet<>(new JWKSet(signingKey));
    }

    @Bean
    JwtDecoder issuerJwtDecoder(RSAKey signingKey, IssuerProperties settings) throws JOSEException {
        NimbusJwtDecoder decoder = NimbusJwtDecoder.withPublicKey(signingKey.toRSAPublicKey()).build();
        decoder.setJwtValidator(JwtValidators.createDefaultWithIssuer(settings.issuer()));
        return decoder;
    }

    @Bean
    OAuth2TokenCustomizer<JwtEncodingContext> ordersAudience() {
        return context -> {
            if (OAuth2TokenType.ACCESS_TOKEN.equals(context.getTokenType())
                    && context.getAuthorizedScopes().contains("orders.read")) {
                context.getClaims().audience(List.of("orders-api")); // Do not change the ID token.
            }
        };
    }
}
```

**Key points**
- Scope the issuer chain to its endpoints and leave form login to the second chain.
- Store client registrations, grant state, and user consent separately.
- Customize the access token audience without changing the ID token audience.

## Under the Hood

At startup, `HttpSecurity.build()` creates the two `SecurityFilterChain` instances. The authorization server configurer registers endpoint matchers, protocol filters, and authentication providers. The application also creates its client repository, authorization and consent services, and signing key. There are no authorization codes yet: those are created for individual requests.

At run time, `FilterChainProxy` tests the chains in order and uses the first match. The filters run on the servlet request thread. A redirect ends that request; following it starts another request, which may run on a different thread or reach a different replica. Neither a Java call stack nor a thread-local variable keeps a grant alive across the redirect.

### Authorize the user and save a code

```mermaid
sequenceDiagram
    participant B as Browser
    participant F as Chain proxy
    participant A as Authorize
    participant L as Login
    participant S as State store
    B->>F: GET authorize
    F->>A: Run protocol filters
    F-->>B: Redirect to login
    B->>F: GET /login
    F->>L: Run login-page filter
    L-->>B: Return login form
    B->>F: POST /login
    F->>L: Run form authentication
    L-->>B: Redirect to saved request
    B->>F: Resume authorize
    F->>A: Run with signed-in user
    A->>S: Save pending authorization with consent state
    A-->>B: Show consent form
    B->>F: POST /oauth2/authorize with approval
    F->>A: Run issuer chain
    A->>S: Load pending authorization by consent state
    A->>S: Save consent and authorization code
    A-->>B: Redirect with code and original client state
```
1. **Browser** sends `GET /oauth2/authorize` to **Chain proxy**. The request includes `client_id`, the callback, requested scopes, `state`, and the PKCE challenge.
2. **Chain proxy** selects the issuer chain. In **Authorize**, `OAuth2AuthorizationEndpointFilter` converts the request into an authentication request. `OAuth2AuthorizationCodeRequestAuthenticationProvider` looks up the `RegisteredClient` and checks request parameters against its registration.
3. When the user still needs to sign in, processing reaches the issuer chain's authentication entry point. **Chain proxy** returns the redirect to **Browser**; the original request is saved so the user can resume it.
4. **Browser** returns to **Chain proxy** on `/login` to load and submit the login form.
5. **Chain proxy** selects **Login**. `UsernamePasswordAuthenticationFilter` handles the credentials; `DaoAuthenticationProvider` uses the user details service and password encoder to check Mira's password.
6. On success, **Login** saves the authenticated user in the security context for the session and redirects **Browser** to the saved authorization request.
7. **Browser** resumes the request through **Chain proxy**, sending its session cookie.
8. **Chain proxy** routes the request to **Authorize** with the signed-in principal available. The provider can now decide whether Mira must approve the requested access.
9. For Mira's first request for `orders.read`, **Authorize** saves a pending authorization through `OAuth2AuthorizationService` in **State store**, with the original request and a newly generated consent state. It then sends **Browser** a consent form. No code has been issued yet.
10. **Browser** posts the decision to `/oauth2/authorize` through the issuer chain. `OAuth2AuthorizationConsentAuthenticationProvider` uses the submitted consent state, not Checkout's original `state`, to look up the pending authorization.
11. On approval, **Authorize** records consent through `OAuth2AuthorizationConsentService` and updates the authorization with the code through `OAuth2AuthorizationService`. The authorization retains the original request, including the PKCE challenge.
12. **Authorize** redirects **Browser** to the callback with the code and original `state`. Checkout must compare that state against what it stored before starting the flow.

### Authenticate the client and redeem the code

```mermaid
sequenceDiagram
    participant C as Checkout
    participant F as Client filter
    participant T as Token filter
    participant S as State store
    participant G as Signer
    C->>F: POST token with Basic auth
    F->>S: Find saved PKCE challenge
    F->>T: Continue as checkout-web
    T->>S: Load code authorization
    T->>G: Sign access and ID tokens
    T->>S: Save tokens and consume code
    T-->>C: Return token response
```
1. **Checkout** posts to `/oauth2/token`. It sends HTTP Basic client credentials and form fields containing the authorization code, callback, and verifier. **Client filter** is `OAuth2ClientAuthenticationFilter`, which runs before grant handling.
2. In **Client filter**, `ClientSecretAuthenticationProvider` checks the secret against the registered client's encoded secret. For this exchange it also checks the verifier against the challenge in **State store**. Knowing the secret does not make a mismatched verifier acceptable.
3. **Client filter** makes the authenticated client available and continues to **Token filter**, `OAuth2TokenEndpointFilter`. There is no browser login in this request.
4. **Token filter** dispatches the authorization code grant to `OAuth2AuthorizationCodeAuthenticationProvider`. The provider loads the authorization from **State store** and checks that the code is active, belongs to the authenticated client, and is being redeemed with the expected redirect URI.
5. The provider calls the token generator. For this registration, **Signer** is the JWT path: `JwtGenerator` assembles claims, runs `ordersAudience`, and passes the claims and headers to `NimbusJwtEncoder`. The encoder uses the signing key from the `JWKSource`. The refresh token is generated separately; it is not a JWT in this example.
6. **Token filter**, through the grant provider, saves the authorization with the issued tokens and invalidates the code in **State store**. This write happens before the success response is sent.
7. **Token filter** returns the token response to **Checkout**. Losing that response in transit does not undo the write, which is why retrying an exchange is not equivalent to retrying a read.

A refresh exchange begins with the same client authentication step, but `OAuth2RefreshTokenAuthenticationProvider` handles the grant. It finds the authorization by refresh token, checks that the token is active and belongs to the client, and does not allow the client to expand its original scopes. Here the successful refresh stores a replacement refresh token. Its configured lifetime is not an overall limit on how long the user can keep renewing access.

### See It Yourself

Temporarily add this to the issuer's `application.yml` to watch chain selection. Set a breakpoint in `OAuth2AuthorizationCodeAuthenticationProvider.authenticate` to see grant handling. Compare it with a breakpoint in `ClientSecretAuthenticationProvider.authenticate`: the latter is reached first on the token request. Use disposable credentials and keep the debugger and trace logs local.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

```bash
curl -fsS http://localhost:9000/.well-known/openid-configuration
curl -fsS http://localhost:9000/oauth2/jwks
```

Discovery shows clients where to send protocol requests. The JWKS response shows verifiers the public key and its `kid`, not the private key. Repeat the second command after restarting the lab to see why the generated key is unsuitable for a deployment.

**Key points**
- Separate browser requests resume through a session; separate grant requests resume through stored authorization state.
- Client authentication and PKCE checks precede authorization code grant handling.
- Spring saves the issued tokens and invalidated code before returning success.

## Make State and Keys Survive Deployment

Two replicas using the lab's memory stores cannot redeem one another's authorization codes. Two replicas generating independent keys cannot reliably publish a common verification set. Fix both problems. Adding a shared database does not fix signing, and copying a signing key does not share grant state.

```mermaid
flowchart LR
    A["Current key signs"] --> B["Publish both public keys"]
    B --> C["Switch active signer"]
    C --> D["Keep old key available"]
    D --> E["Retire old public key"]
```
1. **Current key signs** represents the starting state: new tokens carry the current key's identifier.
2. **Publish both public keys** adds the next verification key while still signing with the current one. This gives verifiers time to refresh their caches.
3. **Switch active signer** begins issuing tokens with the new private key and its distinct `kid`. All replicas must agree on which key signs.
4. **Keep old key available** lets recipients verify still-valid tokens signed before the switch. Only the old public key needs to remain available for this purpose.
5. **Retire old public key** removes it once the tokens it signed are no longer acceptable, allowing for clock skew. A compromised key is an incident, not a normal rotation.

### Replace memory stores with shared persistence

For the JDBC variant, add `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`, to the Maven dependencies. Start with the schema scripts shipped in the authorization server module. Adapt and test them against PostgreSQL, including how large token and attribute values are stored. Apply the schema as a migration before starting the application.

```java
package com.example.issuer;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcOperations;
import org.springframework.security.oauth2.server.authorization.JdbcOAuth2AuthorizationConsentService;
import org.springframework.security.oauth2.server.authorization.JdbcOAuth2AuthorizationService;
import org.springframework.security.oauth2.server.authorization.OAuth2AuthorizationConsentService;
import org.springframework.security.oauth2.server.authorization.OAuth2AuthorizationService;
import org.springframework.security.oauth2.server.authorization.client.JdbcRegisteredClientRepository;
import org.springframework.security.oauth2.server.authorization.client.RegisteredClientRepository;

@Configuration(proxyBeanMethods = false)
@Profile("jdbc")
public class JdbcIssuerState {

    @Bean
    RegisteredClientRepository registeredClients(JdbcOperations jdbc) {
        return new JdbcRegisteredClientRepository(jdbc);
    }

    @Bean
    OAuth2AuthorizationService authorizations(JdbcOperations jdbc, RegisteredClientRepository clients) {
        return new JdbcOAuth2AuthorizationService(jdbc, clients); // Replicas share grant state.
    }

    @Bean
    OAuth2AuthorizationConsentService consents(JdbcOperations jdbc, RegisteredClientRepository clients) {
        return new JdbcOAuth2AuthorizationConsentService(jdbc, clients);
    }
}
```

With the `jdbc` profile active, provision `checkout-web` in the repository before sending traffic. Use the same registration fields as in the lab, but set the deployed callback and a real client secret. Keep the internal registration ID stable: saved grants refer to it. Also plan for browser session continuity. The JDBC authorization service does not share the servlet session that holds Mira's login and saved request.

Treat authorization rows as sensitive: they can contain token values. Define cleanup around the lifetime of the entire authorization, not just its first five-minute access token. Under load, watch the database connection pool and the latency of authorization lookups and writes. A burst of refreshes can exhaust that pool and tie up servlet request threads even while the Orders API is still accepting previously issued tokens.

### Load a durable signing key

This replacement loads one key from a PKCS#12 keystore, a file format for private keys and certificates. Use the `keystore` profile and provision the same key to every replica. This fixes startup key churn; it is not a multi-key rotation implementation.

```java
package com.example.issuer;

import java.io.IOException;
import java.io.InputStream;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.interfaces.RSAPrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.util.Arrays;

import com.nimbusds.jose.jwk.RSAKey;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.core.io.Resource;

@Configuration(proxyBeanMethods = false)
@Profile("keystore")
public class KeystoreSigningKey {

    @Bean
    RSAKey loadSigningKey(
            @Value("${checkout.key-store}") Resource location,
            @Value("${checkout.key-store-password}") String password,
            @Value("${checkout.key-alias}") String alias)
            throws GeneralSecurityException, IOException {
        char[] storePassword = password.toCharArray();
        try (InputStream input = location.getInputStream()) {
            KeyStore keyStore = KeyStore.getInstance("PKCS12");
            keyStore.load(input, storePassword);
            Certificate certificate = keyStore.getCertificate(alias);
            if (!(keyStore.getKey(alias, storePassword) instanceof RSAPrivateKey privateKey)
                    || certificate == null
                    || !(certificate.getPublicKey() instanceof RSAPublicKey publicKey)) {
                throw new IllegalStateException("Expected an RSA key entry: " + alias);
            }
            return new RSAKey.Builder(publicKey)
                    .privateKey(privateKey)
                    .keyID(alias) // Use a distinct alias for each new key.
                    .build();
        } finally {
            Arrays.fill(storePassword, '\0');
        }
    }
}
```

Add the profile-specific settings in `application-keystore.yml`. Mount the keystore outside the application image and supply the password separately. This example assumes the entry uses the store password.

```yaml
checkout:
  key-store: "${ISSUER_KEYSTORE_LOCATION}"
  key-store-password: "${ISSUER_KEYSTORE_PASSWORD}"
  key-alias: "${ISSUER_KEY_ALIAS}"
```

To implement the overlap in the diagram, extend the key source and issuer decoder to verify both keys, and make signing select the active `kid` explicitly. Replacing the file in this single-key example does not reload the singleton beans. Test a token issued just before the switch against every replica and against a verifier with a warm key cache.

**Key points**
- Share authorization data and preserve login sessions; they solve different continuity problems.
- Keep a stable issuer URL and signing identity across replicas.
- Publish the next public key before signing with it, and keep the previous public key during overlap.

## What Spring Authorization Server Is NOT

```mermaid
flowchart LR
    U["User authentication"] -->|Identifies user| I["Issuer"]
    I -->|Issues scoped token| C["Checkout"]
    C -->|Presents token| A["Orders API"]
    A -->|Checks permission| R["Order record"]
```
1. **User authentication** identifies Mira to **Issuer**. The issuer does not need to own the organization's user directory.
2. **Issuer** gives **Checkout** a token with the access granted for this request.
3. **Checkout** presents the access token to **Orders API**, which verifies it and checks that it was meant for that API.
4. **Orders API** checks permission against the **Order record** before returning it. The issuer did not decide whether Mira may see a particular record.

### It is not a user directory

`InMemoryUserDetailsManager` supplies a user for this exercise, not a lifecycle for employee or customer accounts. Password recovery, account termination, and multifactor enrollment remain separate responsibilities. If an existing provider already supplies the issuer, client policies, and account controls you need, a separate authorization server adds an on-call obligation without necessarily adding a useful capability.

### It is not the Orders API's permission engine

A token signed by this issuer is not automatically an Orders token. For a separate Spring Boot Orders API with resource-server auto-configuration, this configuration checks the issuer but leaves the intended recipient unspecified:

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: http://localhost:9000 # Incomplete: also require the Orders audience.
```

Require the audience you issued for Orders:

```yaml
spring:
  security:
    oauth2:
      resourceserver:
        jwt:
          issuer-uri: http://localhost:9000
          audiences:
            - orders-api # Reject tokens issued for another recipient.
```

The API still needs to require `orders.read` for the operation and check that Mira owns the requested order. Audience, scope, and ownership answer three different questions: was the token for this API, was this kind of operation granted, and may this user access this record?

### It is not a switch that recalls signed tokens

If the Orders API validates JWTs locally, deleting an authorization row does not change the signature on a token the API already received. Revoking a refresh token can prevent future renewal, but the existing access token can remain usable until expiration. If access must stop sooner, design for a live status check, such as token introspection, where the API asks whether a token is active. That check adds a network dependency and a failure mode to API requests.

**Key points**
- An issuer can use an existing user authentication system.
- The Orders API owns audience, scope, and record-level checks.
- Local JWT validation does not automatically observe changes to server-side grant state.

## Putting It All Together

Run the lab once without a restart, then repeat with one deliberate failure at a time. This separates a bad redirect or verifier from a persistence failure. Use Java 25 and run the issuer in the foreground:

```bash
export CHECKOUT_CLIENT_SECRET=local-client-secret
export CHECKOUT_DEMO_PASSWORD=local-user-password
mvn spring-boot:run
```

In a second terminal, simulate the server side of Checkout. The nonce is a value an OIDC client sends and later checks in the ID token to tie it to the sign-in request. Keep the values in this shell while you sign in.

```bash
export CHECKOUT_CLIENT_SECRET=local-client-secret
verifier="$(openssl rand -hex 32)"
challenge="$(
  printf '%s' "$verifier" |
    openssl dgst -sha256 -binary |
    openssl base64 -A |
    tr '/+' '_-' |
    tr -d '='
)"
state="$(openssl rand -hex 16)"
nonce="$(openssl rand -hex 16)"

printf '%s\n' \
  "http://localhost:9000/oauth2/authorize?response_type=code&client_id=checkout-web&redirect_uri=http%3A%2F%2F127.0.0.1%3A8081%2Fcallback&scope=openid%20orders.read&state=$state&nonce=$nonce&code_challenge=$challenge&code_challenge_method=S256"
```

```mermaid
flowchart LR
    A["Start authorization"] --> B["Sign in and approve"]
    B --> C["Compare callback state"]
    C -->|Matches| D["Redeem code"]
    C -->|Mismatch| E["Stop"]
    D --> F["Inspect token response"]
```
1. **Start authorization** uses the URL printed by the second shell. The shell retains the verifier, state, and nonce.
2. **Sign in and approve** uses `mira` and the demo password. Approve `orders.read` when prompted.
3. **Compare callback state** uses the callback's `state`, not a value copied from the original outbound URL.
4. If it matches, **Redeem code** sends the callback's code and the verifier retained by the shell.
5. If it does not match, **Stop** without sending anything to the token endpoint. That callback is not tied to this run.
6. **Inspect token response** checks that the exchange returned an access token, refresh token, and ID token for the approved request.

Open the URL in your browser with the network log preserved. Nothing needs to listen on `127.0.0.1:8081` for this exercise. Read the callback URL from the redirect's `Location` header, keeping the code local. In the same shell that generated the verifier, supply the returned values:

```bash
returned_state='paste-state-from-callback'
code='paste-code-from-callback'

if [ "$returned_state" != "$state" ]; then
  printf '%s\n' 'State mismatch: not exchanging the code' >&2
else
  curl --silent --show-error --fail-with-body \
    --user "checkout-web:$CHECKOUT_CLIENT_SECRET" \
    --data-urlencode 'grant_type=authorization_code' \
    --data-urlencode "code=$code" \
    --data-urlencode 'redirect_uri=http://127.0.0.1:8081/callback' \
    --data-urlencode "code_verifier=$verifier" \
    http://localhost:9000/oauth2/token
fi
```

This shell exercise stops at the protocol response. It is not an OIDC client implementation. Real Checkout code should use an OIDC client library to validate the ID token's signature, issuer, audience, time claims, and nonce before treating Mira as signed in. Do not paste real token responses into a terminal transcript or a ticket.

Run a fresh authorization and change the verifier during redemption; the exchange must fail. In another run, redeem a fresh code successfully and try redeeming it again; the second exchange must not succeed. Finally, restart the lab after consent but before redemption. Now the correct verifier is not enough: the restart erased the in-memory authorization containing the code and its PKCE challenge. In a deployment with shared state, repeat that last check by authorizing on one replica and redeeming on another.

**Key points**
- Verify success and rejection paths separately with fresh grants.
- A shell trace shows protocol messages; it does not replace ID token validation.
- Test cross-replica redemption and key overlap before sending production traffic.
