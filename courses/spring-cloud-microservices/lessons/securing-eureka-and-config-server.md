# Securing Eureka and Config Server

At 09:00, a new `orders` instance starts. It asks Config Server how many items to process in a batch, then registers its address with Eureka. Other services discover that address by reading the registry. None of these requests goes through the public API gateway.

Before the change, both servers accepted requests from anything on the private network. That made development easy, but a workload that could reach Config Server could read settings it did not need. A workload that could reach Eureka could change the registry that other services used to find `orders`.

The team first added a single password to both servers. That blocked anonymous requests, but it did not answer the important question: should a monitoring job that reads the registry also be able to remove an instance? One valid password still conferred too much authority.

After the change, `orders` reads only its approved configuration, and a monitoring identity can read the registry but cannot write to it. The two servers use different credentials and require HTTPS. `orders` knows the Config Server address before startup, so getting its first settings does not depend on discovery.

**Securing Eureka and Config Server means verifying who can read configuration or change discovery state, then limiting each verified caller to the operations it needs.**

## Draw the Trust Boundary

Eureka and Config Server are part of the *control plane*: the systems that tell workloads where to send requests and how to run. The *data plane* is where application work happens, such as placing an order or charging a payment. A control-plane error can change the behavior of many data-plane requests without sending any of those requests itself.

*Authentication* verifies a caller’s identity. *Authorization* decides what that identity may do. Here, HTTP Basic supplies the identity: the client sends a username and password in the `Authorization` header. Basic encodes those values; it does not encrypt them. Transport Layer Security (TLS), used by HTTPS, protects the header and lets the client verify it reached the intended server.

```mermaid
flowchart LR
    Orders["Orders"] -->|Read approved settings| Config["Config Server"]
    Config -->|Read tracked files| Git["Config Git repository"]
    Orders -->|Register, renew, and fetch| Registry["Eureka"]
    Monitor["Registry monitor"] -->|Fetch only| Registry
```
1. `Orders` reads approved settings from `Config Server` using its configuration identity. It discovers neither the address nor the credentials from the server it is about to contact.
2. `Config Server` reads tracked files from the `Config Git repository`. In production, its Git identity is separate from the identities that call its HTTP API.
3. `Orders` uses a different identity with `Eureka` to register its address, renew the registration, and fetch the registry. It also uses that identity to cancel its registration on normal shutdown.
4. `Registry monitor` can fetch registry data from `Eureka`, but its identity cannot register, renew, or cancel an instance.

An *allowlist* is the set of requests you permit; everything else is denied. For Config Server, allow the exact application, profile, and label combinations the client needs. The application is the configuration name, a profile selects environment-specific settings, and a label selects a Git revision such as the `main` branch. This lesson permits the `orders` application with the `default` and `prod` profiles on `main`.

For Eureka, permit registry reads to both identities and permit the three instance operations only to the writer. This distinction protects the registry from a read-only account. It does **not** prove that a writer owns the instance named in a request. Keep this policy inside a trust zone where granting registry-wide instance writes is acceptable.

Put both servers on private addresses and restrict which workloads may connect. Network restrictions reduce who can attempt authentication; they do not replace it. Use stable private names for initial contact so neither Config Server nor Eureka needs to tell `orders` how to reach the other.

**Key points**
- Authenticate the caller and authorize the operation separately.
- Use different credentials for Config Server, Eureka, and the configuration repository.
- Keep the first Config Server lookup independent of Eureka.

## Wire the Two Servers

Use three Spring Boot applications: `config-server`, `registry`, and `orders`. Each has its own `application.yml`. On each server, a `SecurityFilterChain` defines the servlet filters and authorization rules applied to incoming HTTP requests. A *role* is a named permission grouping you assign to an authenticated identity.

```mermaid
flowchart LR
    ConfigReq["Authenticated config request"] --> ConfigRule{"GET, approved path, and role match?"}
    ConfigRule -->|Yes| Env["Serve environment"]
    ConfigRule -->|No| Deny["Deny request"]
    RegistryReq["Authenticated Eureka request"] --> RegistryRule{"Method, path, and role match?"}
    RegistryRule -->|Yes| Action["Run registry operation"]
    RegistryRule -->|No| Deny
```
1. An `Authenticated config request` that reaches authorization is checked for the GET method, an approved path, and the config role.
2. A match reaches `Serve environment`: the caller has the config role and sends a GET to one of the two allowed paths.
3. A nonmatch reaches `Deny request`, so the caller cannot select a different application, profile, label, or separately routed format. The rule does not check the `Accept` header on the two allowed paths.
4. An `Authenticated Eureka request` reaches `Method, path, and role match?`. This rule checks the HTTP operation as well as the path.
5. A match reaches `Run registry operation`: a reader may fetch, and a writer may fetch or perform one of the approved instance operations.
6. A nonmatch reaches `Deny request`. In particular, a reader with a valid password cannot use the writer’s endpoints.

### Dependencies

Use the Spring Boot parent and import the Spring Cloud bill of materials, which supplies compatible versions for the Cloud dependencies. This is the `config-server` module’s `pom.xml`:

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
  <artifactId>config-server</artifactId>
  <version>1.0.0</version>
  <properties>
    <java.version>25</java.version>
    <spring-cloud.version>2026.0.0</spring-cloud.version>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-dependencies</artifactId>
        <version>${spring-cloud.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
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
      <groupId>org.springframework.cloud</groupId>
      <artifactId>spring-cloud-config-server</artifactId>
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

For `registry`, keep the two Boot starters and replace `spring-cloud-config-server` with `spring-cloud-starter-netflix-eureka-server`. For `orders`, keep the Web MVC starter, remove the server-side security starter from this example module, and use `spring-cloud-starter-config` and `spring-cloud-starter-netflix-eureka-client` in place of the Config Server dependency. The Cloud artifacts all use `org.springframework.cloud`. The `orders` application below exposes no order-handling API; secure any such API separately.

### Config Server: Approve Exact Reads

The example uses an `InMemoryUserDetailsManager`, a Spring Security account store held in the server process. The server receives an encoded password in the form `{bcrypt}` followed by the password hash; the client receives the original password. Supply both through your deployment’s secret mechanism, not through the configuration repository. The server account store fits a small demonstration; rotating or revoking many identities across replicas calls for centrally managed identity.

```java
package com.example.configserver;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.config.server.EnableConfigServer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;

@SpringBootApplication
@EnableConfigServer
public class ConfigServerApplication {
    public static void main(String[] args) {
        SpringApplication.run(ConfigServerApplication.class, args);
    }
}

@Configuration(proxyBeanMethods = false)
class ConfigServerSecurity {
    private final String ordersHash;

    ConfigServerSecurity(@Value("${control-plane.orders-hash}") String ordersHash) {
        this.ordersHash = ordersHash;
    }

    @Bean
    UserDetailsService configUsers() {
        return new InMemoryUserDetailsManager(
                User.withUsername("config-orders")
                        .password(ordersHash)
                        .roles("CONFIG_ORDERS")
                        .build());
    }

    @Bean
    PasswordEncoder configPasswordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    SecurityFilterChain configSecurity(HttpSecurity http) throws Exception {
        return http
                .sessionManagement(session -> session
                        .sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .httpBasic(Customizer.withDefaults())
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers(HttpMethod.GET,
                                "/orders/default/main", "/orders/prod/main")
                        .hasRole("CONFIG_ORDERS")
                        .anyRequest().denyAll()) // No alternate config routes.
                .build();
    }
}
```

The Config Server’s `application.yml` points to a Git repository that already has a `main` branch. For a local exercise, `CONFIG_GIT_URI` can be a `file:` URI for a local Git repository with committed settings. For a remote repository, give the server read access through a dedicated credential appropriate to the Git transport.

```yaml
server:
  port: 8888
  ssl:
    certificate: "file:/run/tls/config.crt"
    certificate-private-key: "file:/run/tls/config.key"
spring:
  application:
    name: config-server
  cloud:
    config:
      server:
        git:
          uri: "${CONFIG_GIT_URI}"
          clone-on-start: true
control-plane:
  orders-hash: "${CONFIG_ORDERS_HASH}"
```

Commit `orders-prod.yml` to that repository, not to the `orders` application. The example setting is intentionally not a secret.

```yaml
orders:
  processing:
    max-items: 12
```

### Eureka: Separate Fetches from Writes

A *lease* is a time-limited registry entry that a client keeps alive by sending renewals, also called heartbeats. The registry policy allows registration, renewal, and cancellation for the writer. It denies the dashboard and the dedicated status-override and peer-replication routes. The method-and-path policy does not validate status metadata in a registration or reject a replication header on the allowed instance routes.

Cross-site request forgery (CSRF) is when a site induces a browser to send a request with credentials the browser already has. Spring Security checks for a CSRF token on unsafe methods by default. Stock Eureka clients do not fetch or send that token. Exempt only the three machine-client writes, and keep this listener and its credentials out of browser workflows. A stateless Basic-authenticated endpoint is not inherently safe from CSRF: a browser can remember Basic credentials.

```java
package com.example.registry;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.netflix.eureka.server.EnableEurekaServer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher;

@SpringBootApplication
@EnableEurekaServer
public class RegistryApplication {
    public static void main(String[] args) {
        SpringApplication.run(RegistryApplication.class, args);
    }
}

@Configuration(proxyBeanMethods = false)
class RegistrySecurity {
    private final String writerHash;
    private final String readerHash;

    RegistrySecurity(
            @Value("${control-plane.writer-hash}") String writerHash,
            @Value("${control-plane.reader-hash}") String readerHash) {
        this.writerHash = writerHash;
        this.readerHash = readerHash;
    }

    @Bean
    UserDetailsService registryUsers() {
        return new InMemoryUserDetailsManager(
                User.withUsername("registry-writer")
                        .password(writerHash)
                        .roles("REGISTRY_WRITER")
                        .build(),
                User.withUsername("registry-reader")
                        .password(readerHash)
                        .roles("REGISTRY_READER")
                        .build());
    }

    @Bean
    PasswordEncoder registryPasswordEncoder() {
        return PasswordEncoderFactories.createDelegatingPasswordEncoder();
    }

    @Bean
    SecurityFilterChain registrySecurity(HttpSecurity http) throws Exception {
        var paths = PathPatternRequestMatcher.withDefaults();
        var registration = paths.matcher(HttpMethod.POST, "/eureka/apps/{application}");
        var renewal = paths.matcher(HttpMethod.PUT, "/eureka/apps/{application}/{instance}");
        var cancellation = paths.matcher(HttpMethod.DELETE, "/eureka/apps/{application}/{instance}");

        return http
                .sessionManagement(session -> session
                        .sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .httpBasic(Customizer.withDefaults())
                .csrf(csrf -> csrf
                        .ignoringRequestMatchers(registration, renewal, cancellation))
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers(HttpMethod.GET,
                                "/eureka/apps", "/eureka/apps/", "/eureka/apps/delta")
                        .hasAnyRole("REGISTRY_READER", "REGISTRY_WRITER")
                        .requestMatchers(registration, renewal, cancellation)
                        .hasRole("REGISTRY_WRITER") // A CSRF exemption does not grant access.
                        .anyRequest().denyAll())
                .build();
    }
}
```

The registry’s `application.yml` runs one standalone server. Disable its client registration and fetch, and point its service URL at its own instance hostname so Eureka excludes that URL from the peer list.

```yaml
server:
  port: 8761
  ssl:
    certificate: "file:/run/tls/eureka.crt"
    certificate-private-key: "file:/run/tls/eureka.key"
spring:
  application:
    name: registry
eureka:
  instance:
    hostname: eureka.internal
  client:
    register-with-eureka: false
    fetch-registry: false
    service-url:
      defaultZone: "https://eureka.internal:8761/eureka/"
control-plane:
  writer-hash: "${EUREKA_WRITER_HASH}"
  reader-hash: "${EUREKA_READER_HASH}"
```

### Orders: Keep Bootstrap Inputs Local

*Bootstrap inputs* are the settings a process needs before it can load remote configuration. Keep the Config Server URL and client credentials local to the deployment. Keep the profile and label explicit so the server and client agree on which routes must work. Both server certificates must cover their private DNS names, and the issuing certificate authority must be trusted by the `orders` JVM.

```yaml
server:
  port: 8081
spring:
  application:
    name: orders
  profiles:
    active: prod
  config:
    import: "configserver:https://config.internal:8888" # Required, not optional.
  cloud:
    config:
      username: config-orders
      password: "${CONFIG_ORDERS_PASSWORD}"
      label: main
      request-connect-timeout: 2000
      request-read-timeout: 5000
eureka:
  client:
    service-url:
      defaultZone: "https://registry-writer:${EUREKA_WRITER_PASSWORD}@eureka.internal:8761/eureka/"
```

Config Client accepts separate username and password properties. For Eureka’s built-in Basic support, the example uses the credentials portion of the service URL. Provision a strong random registry password using URL-unreserved characters, and treat the **resolved URL** as a secret. Do not put it in a client log, command-line argument, or ticket. Preserve the `defaultZone` spelling; it is a map key.

The client also validates the required configuration. A successful HTTP response does not prove that the expected property was present.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(OrdersApplication.ProcessingLimits.class)
public class OrdersApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }

    @ConfigurationProperties("orders.processing")
    public record ProcessingLimits(int maxItems) {
        public ProcessingLimits {
            if (maxItems < 1) {
                throw new IllegalArgumentException(
                        "orders.processing.max-items must be positive");
            }
        }
    }
}
```

**Key points**
- Match Config Server access on method and exact path, not just on a valid password.
- Exempt only the supported Eureka writes from CSRF checks and still authorize every write.
- Keep bootstrap credentials local and validate the settings the application actually needs.

## Under the Hood

There are two distinct timelines. Config Client fetches settings during startup, before ordinary application beans exist. Eureka traffic continues after startup on background tasks. The servers build their security policy once, but apply it separately to every incoming request.

### Config: From Import to Property Sources

`SpringApplication.run` prepares the application environment before refreshing the application context. The environment holds *property sources*: named collections of settings that Spring consults in order. During that preparation, `ConfigDataEnvironmentPostProcessor` processes local configuration and its imports. The `configserver:` prefix selects `ConfigServerConfigDataLocationResolver`, which resolves the location for `ConfigServerConfigDataLoader` to load.

```mermaid
sequenceDiagram
    participant Boot as Boot
    participant Load as Config Loader
    participant Web as HTTPS Servlet Container
    participant Sec as Security
    participant Env as Config Controller
    participant Repo as Environment Repository
    participant Git as Git Checkout
    Boot->>Load: Load resolved configserver import
    Load->>Web: Send GET with Basic over verified TLS
    Web->>Sec: Run servlet security filters
    Sec->>Sec: Verify credentials, method, path, and role
    Sec->>Env: Continue to MVC handler if authorized
    Env->>Repo: Request application, profile, and label
    Repo->>Git: Read configuration at main
    Git-->>Repo: Supply configuration files
    Repo-->>Env: Return environment with ordered property sources
    Env-->>Web: Produce environment JSON
    Web-->>Load: Return HTTPS response
    Load-->>Boot: Return ConfigData containing remote property sources
```
1. `Boot` processes the `configserver:` import and calls the `Config Loader` during environment preparation on the startup thread. The URL and credentials are available from local configuration.
2. `Config Loader` establishes TLS with the Config Server’s HTTPS listener and verifies the server’s identity before sending the GET with the Basic header. A slow or unavailable server delays this startup phase.
3. The servlet container invokes `Security`, which authenticates the caller and checks the GET method, path, and role before the request reaches MVC.
4. If authorized, the filter chain continues and Spring MVC dispatches the request to `EnvironmentController`. A denied request does not reach that handler.
5. `EnvironmentController` asks an `EnvironmentRepository` for the named application, profile, and label. The Git-backed implementation resolves `main` and reads files from the local Git checkout, refreshing it from a remote when needed.
6. The repository implementation builds an environment with ordered property sources from those files. Shared configuration may be included alongside application-specific settings.
7. Spring MVC sends the environment as JSON in the HTTPS response. It describes the requested configuration, not the Config Server process environment.
8. `Config Loader` returns `ConfigData` containing the remote property sources. Boot adds them to the client environment before it binds `ProcessingLimits`.

Config Data can load in two passes: an initial lookup for the `default` profile and a lookup for active profiles once those are established. That is why the allowlist includes both `/orders/default/main` and `/orders/prod/main`. A policy tested only with a manual GET of `prod` can pass that test and still reject a real application startup.

### Security: A Filter Chain, Not a Controller Check

During each server’s startup, `HttpSecurity.build()` assembles a `SecurityFilterChain` with the configured filters and request matchers. At request time, the servlet container invokes a `DelegatingFilterProxy` for Spring Security. `FilterChainProxy` selects the first matching chain. Each application here has one catch-all chain. An unknown path cannot escape through an unmatched chain; if the request reaches authorization, the final `denyAll()` rule denies it.

On a server request thread, `CsrfFilter` checks applicable unsafe requests before Basic authentication. The three Eureka write matchers skip that check. `BasicAuthenticationFilter` decodes a supplied Basic header and hands an authentication request to an `AuthenticationManager`. With the account setup shown, a `ProviderManager` delegates to a `DaoAuthenticationProvider`, which loads the account from `InMemoryUserDetailsManager` and verifies the password using the `PasswordEncoder`.

Spring Security associates a successful identity and its authorities with the current request. `AuthorizationFilter` applies the HTTP method and path rules; `hasRole("CONFIG_ORDERS")` checks for the authority `ROLE_CONFIG_ORDERS`. For a normal API GET, missing or bad credentials result in a `401` challenge. A valid identity that lacks permission receives `403`. With `STATELESS`, the next request does not recover the identity from an HTTP session; it must authenticate again.

### Eureka: From a Lease to a Cached Registry

The Netflix `DiscoveryClient` manages registration, heartbeat, and registry fetch work. The diagram groups the first registration and later scheduled requests by purpose; it does not impose an ordering on the independent heartbeat and fetch tasks.

```mermaid
sequenceDiagram
    participant Client as Discovery Client
    participant Sec as Security
    participant API as Eureka Resources
    participant Reg as Lease Registry
    participant Cache as Response Cache
    Client->>Sec: POST instance registration
    Sec->>API: Forward writer request
    API->>Reg: Store instance and lease
    API-->>Client: Return 204
    Client->>Sec: PUT instance heartbeat
    Sec->>API: Forward writer request
    API->>Reg: Renew existing lease
    API-->>Client: Return renewal result
    Client->>Sec: GET registry
    Sec->>API: Forward permitted read
    API->>Cache: Look up registry response
    Cache-->>API: Return registry payload
    API-->>Client: Return registry data
```
1. `Discovery Client` sends an instance registration to `Security`. The request contains the instance metadata other clients will discover.
2. `Security` forwards the POST to `Eureka Resources` only if the caller has the writer role and the path matches. Eureka’s `/eureka/*` resources are served through Jersey, a Jakarta REST implementation, after the servlet security filters run.
3. `Eureka Resources` uses `ApplicationResource` to register the instance in `Lease Registry`. The registry records a lease containing the instance metadata, indexed by application and instance ID.
4. `Eureka Resources` returns `204` to `Discovery Client` for a successful registration.
5. `Discovery Client` sends later heartbeats to `Security` from scheduled background work. That work is separate from the HTTP threads that handle `orders` traffic.
6. `Security` authenticates each heartbeat and forwards an allowed PUT to `Eureka Resources`.
7. `Eureka Resources` uses `InstanceResource` to renew the entry in `Lease Registry`. Renewal updates lease timing; it does not require another full registration.
8. `Eureka Resources` returns the renewal result to `Discovery Client`. A successful renewal gets `200`; a `404` tells the client the instance needs to register again. A `401` or `403` is a different problem and will not be fixed by re-registering with the same rejected credentials.
9. `Discovery Client` sends a full or incremental registry fetch to `Security`. An incremental fetch asks for registry changes rather than the entire registry.
10. `Security` forwards the GET to `Eureka Resources` if the caller has either permitted role.
11. `Eureka Resources` looks up the representation in `Response Cache`. Eureka’s `ResponseCacheImpl` can reuse a rendered registry response rather than rebuild it for every fetch.
12. `Response Cache` returns a payload to `Eureka Resources`. Lease changes and cache refreshes do not happen at the same instant, so a successful write need not appear immediately in a fetch.
13. `Eureka Resources` returns the data to `Discovery Client`, which maintains a local `Applications` view for lookups. The response cache saves rendering work; it does not bypass authentication or authorization.

### See It Yourself

Temporarily add this to each server’s `application.yml` in a controlled environment. `FilterChainProxy` trace logging lets you see the filter invocation order without adding logging of Basic headers.

```yaml
logging:
  level:
    org.springframework.security.web.FilterChainProxy: TRACE
```

On `orders`, set a breakpoint in `ConfigServerConfigDataLoader.load`. It runs before the `ProcessingLimits` constructor. On Config Server, break in `EnvironmentController` and compare an allowed GET with a request for a different label: only the allowed request reaches the controller. On Eureka, break in the registry’s `renew` method: a valid writer heartbeat reaches it, while a reader’s PUT does not. Remove trace logging after the exercise, and do not dump client request URLs or authorization headers while debugging.

**Key points**
- Config Data imports run before application bean creation and can require both default and active-profile reads.
- Authentication and authorization run before either server’s resource handler, even on a cached registry read.
- Eureka distinguishes lease state, a cached server response, and the client’s local registry view.

## Make It Survive Production

When a control-plane request fails during a rollout, ask whether the client got an HTTP response before changing credentials or permissions. A certificate mismatch, a denied path, and a slow Git fetch can all look like “failed to load configuration” from the application’s startup log. They need different fixes.

```mermaid
flowchart TD
    Failure["Client cannot sync"] --> Response{"Has an HTTP response?"}
    Response -->|No| Transport["Check DNS, TLS, and timing"]
    Response -->|Yes| Status{"Which status?"}
    Status -->|401| Identity["Check identity"]
    Status -->|403| Permission["Check method, path, and role"]
    Status -->|5xx| Backend["Check server dependencies"]
    Status -->|Other| Resource["Check resource or response"]
```
1. For `Client cannot sync`, start at `Has an HTTP response?` and distinguish transport failure from an HTTP decision.
2. If no response arrived, `Check DNS, TLS, and timing`: verify name resolution, certificate name and trust, then connection and read timeouts.
3. If a response arrived, use `Which status?` to narrow the problem instead of increasing retries.
4. For `401`, `Check identity`: compare the configured username and secret version with the server’s account without printing the password.
5. For `403`, `Check method, path, and role`. For a write, also check whether a CSRF rule rejected the request before Basic authentication.
6. For `5xx`, `Check server dependencies`: for Config Server, inspect Git reachability, repository credentials, and server saturation.
7. For other statuses, `Check resource or response`. A Eureka renewal `404` can mean the lease is missing; a Config Server `200` still requires checking that the expected property arrived.

### Do Not Fix a Denial by Removing the Boundary

This is the wrong response to a Eureka client that registers successfully only after you turn off security checks. The class is deliberately not registered as a configuration bean.

```java
package com.example.registry;

import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

public final class WrongRegistryPolicy {
    private WrongRegistryPolicy() {}

    public static SecurityFilterChain build(HttpSecurity http) throws Exception {
        return http
                .csrf(csrf -> csrf.disable()) // Wrong: removes checks from unrelated routes.
                .httpBasic(Customizer.withDefaults())
                .authorizeHttpRequests(auth -> auth
                        .anyRequest().authenticated()) // Wrong: a reader gets write access.
                .build();
    }
}
```

Use the exact write matchers in `RegistrySecurity` instead. If a new client feature needs another operation, add its method, path, and required role deliberately. A replicated Eureka deployment also needs peer operations. The standalone allowlist denies dedicated peer routes, but shared instance routes still recognize replication-marked requests. Reject those requests from ordinary writers and authorize peer traffic separately. Design and test a separate peer identity and policy before adding replicas. Do not grant peer replication privileges to every application writer.

### Do Not Hide a Required Bootstrap Failure

This import is wrong for a service that must obtain controlled processing limits before serving traffic:

```yaml
spring:
  config:
    import: "optional:configserver:https://config.internal:8888" # Wrong for required settings.
```

The `optional:` prefix can let a missing remote configuration source go unnoticed when a service has local defaults. Use the mandatory import and property validation shown for `orders`. The connection and read timeouts in that example are milliseconds and apply to individual operations, not to the entire startup. Set them using observed network and Git behavior. A strict timeout with a slow server can stall a deployment just as reliably as a bad password. Limit rollout concurrency rather than letting every replacement instance retry at once.

### Size the Authentication and Rotation Work

Basic authentication with a password hash is simple, but the hash check costs CPU on each authenticated request. With 900 instances renewing every 30 seconds, heartbeats alone average 30 authentications per second, before registry fetches, registrations, or bursts. A warm Eureka response cache does not reduce that authentication cost. Measure authentication CPU, request latency, and failed renewals together before choosing a hash cost and server capacity.

A credential rotation can look like a large outage. Eureka clients normally renew every 30 seconds. Its 90-second lease expiry setting does not mean an instance disappears at 90 seconds: effective expiry is about twice that, and eviction scheduling and self-preservation can delay removal further. Self-preservation, on by default, can suspend eviction when too many renewals are missing. Some clients may therefore keep discovering addresses after a bad rotation has stopped their heartbeats.

For production rotation, extend the single-account example to accept a second identity with the same narrow role. Deploy the new identity to the servers first, move clients in batches, and verify both fetches and renewals before removing the old identity. Keep separate counts for `401`, `403`, and renewals of missing leases. A single combined error count cannot tell you whether to roll back a secret, correct a policy, or investigate registry state.

**Key points**
- Diagnose transport, identity, permission, and server failures separately.
- Fail startup when controlled settings are required, but bound each remote operation.
- Size for per-request authentication and rotate with a verified overlap period.

## What Control Plane Security Is NOT

```mermaid
flowchart LR
    Result["Eureka returns Billing address"] --> Billing["Billing checks the caller"]
    Config["Config Server returns settings"] --> Memory["Orders holds the values"]
    Writer["Writer presents credentials"] --> Allowed["Registry allows the operation"]
```
1. `Eureka returns Billing address` tells `orders` where to connect. `Billing checks the caller` on the separate application request; the registry result grants no access to Billing.
2. `Config Server returns settings` puts the returned data in another process. `Orders holds the values` in its environment, so protecting the configuration endpoint alone does not protect every copy.
3. `Writer presents credentials` identifies a caller with a registry write role. `Registry allows the operation` because the method and path match, not because the registry verified who owns that instance ID.

### Not Service-to-Service Authentication

Getting an address from Eureka is not proof that the target is the intended service, and a Eureka password is not an application API credential. Application services still need their own transport and caller checks. Protecting discovery limits who can influence the registry; it does not make every address returned from the registry trustworthy by itself.

### Not a Secret Store

A Git-backed Config Server distributes values. It does not give those values an independent lifetime or erase old copies in Git history, clones, or clients. A response for `orders` can also include properties from a shared file in the repository. Keep bootstrap passwords, Git tokens, private keys, and application secrets out of this repo. Use a secret store designed to control access and rotate secrets.

### Not Per-Instance Ownership

`REGISTRY_WRITER` can operate on instances across the registry paths shown. Giving every workload a different username with the same writer role improves attribution and revocation, but still does not confine a workload to its own instance. If writers do not trust one another, separate their registries by trust zone or enforce an explicit identity-to-instance policy. Do not infer ownership from a caller-supplied application name.

**Key points**
- Discovery credentials do not authorize requests to application APIs.
- Protecting the Config Server endpoint does not make Git or client memory a secret store.
- Registry roles authorize operations, not ownership of individual leases.

## Putting It All Together

Start with a committed `orders-prod.yml` on `main`, issued certificates for the two private names, and accounts provisioned before deployment. Each server gets only its own TLS key and password hashes. `orders` gets the two client passwords and trusts the server certificate authority. Keep the read-only registry credential in your monitoring or test environment, not in `orders`.

```mermaid
flowchart LR
    Provision["Provision trust and accounts"] --> Start["Start both servers"]
    Start --> ConfigCheck["Check Config Server access"]
    ConfigCheck --> Client["Start Orders"]
    Client --> RegistryCheck["Check Eureka access and renewal"]
```
1. `Provision trust and accounts`: install the certificate chain, bind each identity to its role, and put client passwords and server hashes in their respective deployments.
2. `Start both servers`: Config Server resolves its Git backend, and Eureka starts without any peer dependencies in this example.
3. `Check Config Server access`: verify that the intended read succeeds and that anonymous and out-of-scope reads fail.
4. `Start Orders`: confirm that configuration binds and the client registers using its separate registry identity.
5. `Check Eureka access and renewal`: verify reader permissions and watch at least one writer heartbeat. Registration alone does not prove that the renewal route works.

With the private names resolvable, use `curl` from a permitted host. Providing just a username with `--user` makes `curl` prompt for the password. The commands discard bodies so they do not print configuration or registry contents. The comments state the expected status for the policy above.

```bash
status() {
  curl --silent --show-error --cacert ./platform-ca.pem \
    --header 'Accept: application/json' \
    --output /dev/null --write-out '%{http_code}\n' "$@"
}

# 401: anonymous Config Server read
status https://config.internal:8888/orders/prod/main

# 200: approved application, profile, and label
status --user config-orders https://config.internal:8888/orders/prod/main

# 403: the same identity cannot select another label
status --user config-orders https://config.internal:8888/orders/prod/other

# After starting Orders: 200 for a registry read
status --user registry-reader https://eureka.internal:8761/eureka/apps

# 403: the reader cannot reach the renewal operation
status --user registry-reader --request PUT \
  https://eureka.internal:8761/eureka/apps/ORDERS/not-a-real-instance
```

The final PUT uses a nonexistent instance because it is testing authorization, not renewal. The intended result is `403`, not the `404` that an authorized caller could get for a missing lease. Verify real renewal separately with the running `orders` instance. Repeat these checks against each replica if you later scale out; a single replica with stale credentials or a wider policy can make an otherwise correct rollout fail intermittently.

**Key points**
- Test a successful request and a denied request for each boundary.
- Verify Eureka renewal after startup, not just registration.
- Keep TLS verification enabled during both deployment checks and routine operation.
