# Spring Cloud Config Server

A customer puts $60 of groceries in their cart. The shipping service charges $5.99 in production and nothing in staging. That is intentional: staging offers free shipping at $50 so testers can exercise the offer. Production starts at $100. Both run the same Java code.

At first, each deployment carries a copy of its settings. An engineer updates one staging copy and misses another. Two instances now quote different fees, and the on-call engineer cannot tell which version of the policy either instance loaded.

The team moves the settings into Git and puts an HTTP service in front of the repository. Before deploying, an engineer can ask for the staging policy at a specific commit. A new shipping instance can ask for that same commit without rebuilding the application.

That removes the copies but adds a startup dependency. If a new instance cannot get the policy, should it start with a fallback? For settings that change what customers pay, the team decides it is safer to keep the old instances serving than to start a new one with a guessed price.

**Spring Cloud Config Server is an HTTP service that serves application settings selected by application name, profile, and version label.**

## Name the Configuration You Want

Externalized settings are inputs supplied separately from the Java code. The shipping service still decides how to calculate a fee. Git supplies only the two numbers the calculation needs: the threshold and the standard fee.

An **application name** identifies the consumer, here `shipping-service`. A **profile** selects settings for a context, here `staging` or `prod`; `default` requests the baseline in this lab. A **label** selects a revision in the backend. In Git, `main` is a branch whose tip moves as commits are added. A full commit ID names one revision.

```mermaid
flowchart LR
    App["Application: shipping-service"] --> Request["Environment request"]
    Profile["Profile: staging"] --> Request
    Label["Label: main"] --> Request
    Request --> Sources["Ordered property sources"]
    Request --> Version["Git commit ID"]
```

1. **Application: shipping-service** tells the **Environment request** which service-specific files to consider.
2. **Profile: staging** tells the **Environment request** to include staging settings as well as the baseline.
3. **Label: main** tells the **Environment request** to resolve the Git branch named `main`.
4. The **Environment request** returns **Ordered property sources**. A property source is a named group of key-value settings. In the response, higher-priority sources come first.
5. The **Environment request** returns the **Git commit ID** in `version`. Unlike `main`, that ID tells you exactly which revision supplied this response.

The request is `GET /shipping-service/staging/main`. Its JSON response represents the selected settings, not a file download. The `propertySources` array keeps sources separate and in order so you can see both the winning value and the baseline it replaced.

In this lab, the repository's `application.yml` supplies the fee to every application. `shipping-service.yml` sets the baseline threshold, and `shipping-service-staging.yml` and `shipping-service-prod.yml` replace it for their profiles. Keep shared settings small: changing the fee in `application.yml` can affect every consumer at its next startup. A profile selects data; it does not grant permission to read it.

**Key points**
- Application selects the consumer, profile selects the context, and label selects the revision.
- Read `propertySources` to see the server's order and `version` to see the commit.
- A moving branch is convenient for editing; a full commit ID is better for deployment.

## Run the Server and Client

The lab has two Java processes and a separate Git repository. **Config Client** is the Spring Cloud integration that imports remote settings into the shipping process. The shipping controller uses those local values; Config Server is not on the quote request path.

```mermaid
flowchart LR
    Git["Config repository"] -->|Supplies committed files| Server["Config Server :8888"]
    Server -->|Supplies startup settings| Service["Shipping service :8080"]
    Caller["Quote caller"] -->|Sends subtotal| Service
    Service -->|Returns fee| Caller
```

1. The **Config repository** supplies committed files to **Config Server :8888** when it resolves a lookup.
2. **Config Server :8888** supplies startup settings to **Shipping service :8080** before its controller is built.
3. The **Quote caller** sends a subtotal to **Shipping service :8080**.
4. **Shipping service :8080** returns a fee to the **Quote caller** without another Config Server call.

### Build Both Applications

Use Java 25, Maven 3.9 or later, and Git. The example targets Spring Boot `4.2.0` and Spring Cloud `2026.0.0`; use a Maven repository that supplies both. Check `mvn -version` for the JDK Maven actually uses. If your team runs Java 21 and Boot 3.x, use the Cloud release train compatible with that Boot minor. Do not mix that stack with this lab's dependency versions or assume its internal call trace matches line for line.

The root `pom.xml` imports the Spring Cloud bill of materials, or BOM, which supplies versions for the Cloud dependencies in both modules.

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
  <artifactId>shipping-config-lab</artifactId>
  <version>1.0.0-SNAPSHOT</version>
  <packaging>pom</packaging>
  <modules>
    <module>config-server</module>
    <module>shipping-service</module>
  </modules>
  <properties>
    <java.version>25</java.version>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-dependencies</artifactId>
        <version>2026.0.0</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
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

Create `config-server/pom.xml` for the process that serves configuration.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>shipping-config-lab</artifactId>
    <version>1.0.0-SNAPSHOT</version>
  </parent>
  <artifactId>config-server</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.cloud</groupId>
      <artifactId>spring-cloud-config-server</artifactId>
    </dependency>
  </dependencies>
</project>
```

Create `shipping-service/pom.xml` for the process that consumes it.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>shipping-config-lab</artifactId>
    <version>1.0.0-SNAPSHOT</version>
  </parent>
  <artifactId>shipping-service</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.cloud</groupId>
      <artifactId>spring-cloud-starter-config</artifactId>
    </dependency>
  </dependencies>
</project>
```

### Seed the Repository and Start the Server

Put each Java type in its module's `src/main/java` tree, in a file named after the type and a directory matching its package. `@EnableConfigServer` enables the endpoints and repository integration.

```java
package com.example.configserver;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.config.server.EnableConfigServer;

@SpringBootApplication
@EnableConfigServer
public class ConfigServerApplication {

    public static void main(String[] args) {
        SpringApplication.run(ConfigServerApplication.class, args);
    }
}
```

Save this as `config-server/src/main/resources/application.yml`. The unauthenticated lab endpoint binds only to loopback.

```yaml
server:
  address: 127.0.0.1
  port: 8888
spring:
  cloud:
    config:
      server:
        accept-empty: false
        git:
          uri: "${CONFIG_REPO_URI}"
          default-label: main
```

From the lab root, create a scratch repository in a path without spaces. The `file:` URL lets the server use that working copy directly; do not point it at a repository where someone is editing.

```bash
mkdir -p config-repo
git -C config-repo init --object-format=sha1 -b main
printf 'shipping:\n  standard-fee-cents: 599\n' > config-repo/application.yml
printf 'shipping:\n  free-over-cents: 7500\n' > config-repo/shipping-service.yml
printf 'shipping:\n  free-over-cents: 5000\n' > config-repo/shipping-service-staging.yml
printf 'shipping:\n  free-over-cents: 10000\n' > config-repo/shipping-service-prod.yml
git -C config-repo add .
git -C config-repo -c user.name='Config Lab' \
  -c user.email='config-lab@example.test' commit -m 'Set shipping policy'
CONFIG_REPO_URI="file:$(pwd)/config-repo" mvn -pl config-server spring-boot:run
```

From another terminal, compare the same key in the two responses. Staging contributes `5000`; prod contributes `10000`. The baseline `7500` can appear in both responses without winning in either.

```bash
curl -fsS http://127.0.0.1:8888/shipping-service/staging/main
curl -fsS http://127.0.0.1:8888/shipping-service/prod/main
```

### Bind the Policy and Quote a Fee

Save this as `shipping-service/src/main/resources/application.yml`. A **config data import** tells Boot to load settings from another location. This one is required because it omits `optional:`. The client must know where to connect before it can read anything from the server.

```yaml
server:
  address: 127.0.0.1
  port: 8080
spring:
  application:
    name: shipping-service
  config:
    import: "configserver:http://127.0.0.1:8888" # Required startup input.
  cloud:
    config:
      label: main
      request-connect-timeout: 2000
      request-read-timeout: 3000
```

**Binding** converts keys such as `shipping.free-over-cents` into Java values. Register the settings record with `@EnableConfigurationProperties`.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(ShippingProperties.class)
public class ShippingServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShippingServiceApplication.class, args);
    }
}
```

Use `Integer` so a missing value is not mistaken for zero. A zero fee is valid; a missing fee is not.

```java
package com.example.shipping;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties(prefix = "shipping")
public record ShippingProperties(Integer freeOverCents, Integer standardFeeCents) {

    public ShippingProperties {
        if (freeOverCents == null || freeOverCents <= 0) {
            throw new IllegalArgumentException("shipping.free-over-cents must be positive");
        }
        if (standardFeeCents == null || standardFeeCents < 0) {
            throw new IllegalArgumentException("shipping.standard-fee-cents must be non-negative");
        }
    }
}
```

Inject the settings through the controller's constructor. A subtotal equal to the threshold qualifies for free shipping.

```java
package com.example.shipping;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class ShippingQuoteController {

    private final ShippingProperties shipping;

    public ShippingQuoteController(ShippingProperties shipping) {
        this.shipping = shipping;
    }

    @GetMapping("/shipping-quote")
    public ShippingQuote quote(@RequestParam("subtotalCents") int subtotalCents) {
        if (subtotalCents < 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Subtotal cannot be negative");
        }
        int fee = subtotalCents >= shipping.freeOverCents() ? 0 : shipping.standardFeeCents();
        return new ShippingQuote(subtotalCents, fee);
    }

    public record ShippingQuote(int subtotalCents, int shippingCents) {}
}
```

Run the client with `staging` active, then send the quote request from a separate terminal.

```bash
SPRING_PROFILES_ACTIVE=staging mvn -pl shipping-service spring-boot:run
```

```bash
curl -fsS 'http://127.0.0.1:8080/shipping-quote?subtotalCents=6000'
```

Staging returns `shippingCents: 0`. Restarting with `SPRING_PROFILES_ACTIVE=prod` returns `shippingCents: 599` for the same subtotal. Leave a staging instance running for the rollout exercise.

**Key points**
- Supply the import address and application name locally so the first fetch can happen.
- Treat remote settings as startup inputs, not quote-time calls.
- Validate required values even when the server responds successfully.

## Under the Hood

Boot loads config data in two phases. First it loads sources without profiles, which lets an eligible, non-profile-specific local document contribute `spring.profiles.active`. Boot then determines the active profiles and resolves profile-specific config data. A profile-specific document cannot use `spring.profiles.active` to start another round. The `configserver:` resolver contributes nothing to the first phase and resolves its resource only once profiles are known. Config Client also loads remote sources with profile activation ignored, so a file served by Config Server cannot activate a profile. In this lab, expect a single `GET /shipping-service/staging/main`.

```mermaid
sequenceDiagram
    participant Boot as Client Boot
    participant CC as Config Client
    participant MVC as Server MVC
    participant Git as Git adapter
    participant Beans as Client beans
    Boot->>Boot: Determine active profiles from local sources
    Boot->>CC: Resolve profile-specific import
    CC->>MVC: GET /shipping-service/staging/main
    MVC->>Git: Find staging and baseline files at main
    Git-->>MVC: Sources and commit ID
    MVC-->>CC: Staging environment
    CC-->>Boot: Property sources (profile activation ignored)
    Boot->>Beans: Bind values and create beans
```

1. **Client Boot** loads local, non-profile-specific sources and determines the active profiles. Here `SPRING_PROFILES_ACTIVE=staging` selects staging; a local baseline document could supply the selection if a higher-priority source did not.
2. **Client Boot** asks **Config Client** to resolve the `configserver:` import for those profiles. The resolver returned nothing in the earlier pass, which had no profiles.
3. **Config Client** requests `/shipping-service/staging/main` from **Server MVC**.
4. **Server MVC** asks the **Git adapter** for staging and applicable baseline files at `main`; the controller does not read Git itself.
5. The **Git adapter** returns ordered sources and the commit ID it resolved for `main`.
6. **Server MVC** serializes the staging environment to JSON for **Config Client**.
7. **Config Client** converts the entries to property sources, with profile activation ignored, and returns them to **Client Boot**, which applies its configuration precedence rules.
8. **Client Boot** binds the effective values and creates **Client beans**. The controller gets the validated record rather than the server's JSON.

On the client startup thread, `ConfigDataEnvironmentPostProcessor` coordinates config data processing before context refresh. For the `configserver:` import, `ConfigServerConfigDataLocationResolver` returns no resource for the baseline pass and resolves the profile-specific resource once profiles are known. `ConfigServerConfigDataLoader` makes the HTTP calls and converts each response's named maps into property sources. There is no shipping controller yet to make those calls.

On the server, Spring builds `EnvironmentController` and its repository infrastructure at startup. For each lookup, a Tomcat request thread calls the controller, which delegates to `EnvironmentRepository.findOne`. The Git-backed `JGitEnvironmentRepository` uses JGit rather than spawning a `git` process. For hosted Git it uses a working checkout, which it can update according to its refresh settings. The Git path uses `NativeEnvironmentRepository` to read the selected configuration files. The response model, `org.springframework.cloud.config.environment.Environment`, carries the sources and revision. It is not the client's `org.springframework.core.env.Environment`, which resolves keys across local and imported sources.

A moving label is resolved on every lookup. Two instances that start at different times, or that reach replicas which last fetched Git at different times, can get different commits for `main`. Pinning an available full commit ID makes every lookup read the same Git revision; it does not suppress local overrides.

Within one response, the server orders the remote sources. On the client, Boot places the imported sources above the document that declared the import, not above every source in the process. A command-line value can still win. After config data processing, context refresh binds the record and creates the controller. Boot creates the embedded Tomcat during `onRefresh()`; the connectors only open when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton creation.

### See It Yourself

Temporarily set `logging.level.org.springframework.cloud.config.client` to `DEBUG` in the client's `application.yml`, or break in `ConfigServerConfigDataLoader.load` and in the server's `EnvironmentController`. Check the application, profiles, label, and version on the lookup. Then stop the shipping service and run this deliberate override:

```bash
# The app argument wins over the staging value of 5000.
SPRING_PROFILES_ACTIVE=staging mvn -pl shipping-service spring-boot:run \
  -Dspring-boot.run.arguments=--shipping.free-over-cents=8000
```

The staging Config Server URL still offers `5000`, but the `$60` quote now costs `$5.99` because the client bound `8000`. That is the difference between checking the response and checking the running application. Remove the argument and restart staging before the rollout exercise.

**Key points**
- Boot determines active profiles from local sources before the Config Server lookup, and remote files cannot activate profiles.
- A moving label can resolve to a different commit on each lookup or replica.
- The server orders its sources; the client decides the final value using all its sources.

## Design for Startup Failures

A missing response and invalid settings are different failures. A required import makes the first fail startup; the record constructor handles the second. `accept-empty: false` rejects an empty result, but it does not validate application names. Even `/shipping-servcie/staging/main` can find the shared fee. Without the threshold, the shipping service still refuses to start.

```mermaid
flowchart TD
    Start["New instance"] --> Fetch{"Current import load succeeds?"}
    Fetch -->|Yes| Check{"Policy valid?"}
    Fetch -->|No| Retry{"Retry enabled and attempts left for this load?"}
    Retry -->|Yes| Wait["Back off, with jitter if configured"]
    Wait --> Fetch
    Retry -->|No| Stop["Fail startup"]
    Check -->|No| Stop
    Check -->|Yes| Ready["Become ready"]
```

1. A **New instance** attempts the required import before creating its business beans.
2. If the load succeeds, the application checks **Policy valid?** after config data loading, because a successful fetch can still omit required keys.
3. If an exception escapes the load, **Retry enabled and attempts left for this load?** determines whether the configured retry can make another attempt. Trying another URI within a load is a separate decision.
4. If retry is enabled and another attempt is available, the client backs off and repeats the failed load. Jitter varies the delay only when configured.
5. If retry is disabled or the attempts are exhausted, the required import fails startup. An attempt cap is not an elapsed-time deadline.
6. If the policy is invalid, binding fails startup outside the import retry. If the policy is valid, the process can become ready once the rest of startup succeeds.

The wrong fallback for a price is a plausible local policy. This client fragment can start with `$75` instead of `$50` when the remote import is unavailable.

```yaml
spring:
  config:
    import: "optional:configserver:http://127.0.0.1:8888" # Missing remote policy may be tolerated.
shipping:
  free-over-cents: 7500
  standard-fee-cents: 599
```

### Bound the Wait and Provide a Second Server

Run multiple Config Server replicas across independent failure domains. Put them behind a stable load-balanced address, or list their URLs in the client. For the list approach, use a bare `configserver:` import: an address specified in the import takes precedence over `spring.cloud.config.uri`.

For retry support, add `org.springframework.retry:spring-retry` and `org.springframework.boot:spring-boot-starter-aspectj` to the client. Configure the following in the client's base `application.yml`, retaining the application name and the deployment's label. The credentials are supplied locally through environment variables, not fetched from the server they unlock.

```yaml
spring:
  config:
    import: "configserver:" # Required; use the URI list below.
  cloud:
    config:
      uri: "https://config-a.example.test,https://config-b.example.test"
      multiple-uri-strategy: connection-timeout-only
      username: "${CONFIG_CLIENT_USERNAME}"
      password: "${CONFIG_CLIENT_PASSWORD}"
      fail-fast: true
      request-connect-timeout: 1000
      request-read-timeout: 2000
      retry:
        max-attempts: 3
        initial-interval: 500
        multiplier: 2
        max-interval: 2000
        use-random-policy: true
```

The URI strategy controls which failures allow trying the next address. `connection-timeout-only` is for connection failures such as an unreachable server; do not count on it to bypass an HTTP `401` or a backend `500`. Retry is a separate decision. With fail-fast retry enabled, an exception that escapes the load can be retried; the URI strategy is not a filter on retries. Fix bad credentials or a bad repository rather than assuming another attempt will help.

`max-attempts: 3` includes the first attempt. The exponential delay starts at 500 ms, increases by a factor of two, and uses randomized backoff with the configured maximum interval. Connect and read timeouts are in milliseconds. Neither is a wall-clock deadline for the import. For a planning estimate, one lookup × three attempts × two URLs × three seconds of nominal connect and read time gives 18 seconds, before backoff. This is not a guaranteed bound: connection setup, DNS, TLS, and response reads do not together have a three-second total deadline. With a 60-second deployment startup budget, leave time for backoff and the JVM and bean startup too. Measure failure cases on your network; reduce attempts or timeouts if the deployment deadline arrives first.

### Know What Survives a Git Outage

For hosted Git, `spring.cloud.config.server.git.clone-on-start: true` moves the initial clone into server startup. `spring.cloud.config.server.git.refresh-rate: 15` lets a replica reuse its checkout between refresh checks, in seconds. A warm replica can serve a revision already in its checkout when it can complete the lookup without a successful fetch. A cold replica cannot clone an unreachable remote, and a warm replica cannot serve a commit it never fetched. Do not promise stale service on every failure: a refresh or checkout failure can still fail a lookup. Test the exact label with the Git host unavailable.

A **composite repository** combines sources from multiple backends, such as reviewed policy from Git and credentials from Vault, a secrets manager. It is not a fallback chain. Composite order determines precedence; by default a failing member fails the composite lookup. Turning off `spring.cloud.config.server.fail-on-composite-error` can return partial settings instead. That is useful only if consumers can safely tolerate missing members. Check that each backend can resolve the requested selection; a Git commit ID does not pin Vault's values.

**Liveness** asks whether a process should be restarted. **Readiness** asks whether it should receive traffic. Check Config Server readiness with a representative repository lookup, not just an open port. For shipping, a required import and successful binding are startup gates. Once an instance is serving from its validated policy, do not make its readiness or liveness depend on a fresh Config Server round trip. Otherwise one Git outage can evict healthy shipping instances while preventing replacements from starting.

**Key points**
- Required imports, bounded retries, and application validation solve different problems.
- Multiple replicas remove a server-process failure, not a shared Git or Vault failure.
- Budget for the lookup's attempts, failover, backoff, and the rest of application startup.

## What Spring Cloud Config Server Is NOT

```mermaid
flowchart LR
    Config["Config Server"] -->|Answers lookups| Response["Configuration response"]
    Config -->|Does not directly update| Objects["Running beans"]
    Config -->|Does not own| Secrets["Credential lifecycle"]
    Config -->|Does not coordinate| Deploy["Deployment rollout"]
```

1. **Config Server** returns a **Configuration response** when a client asks for one.
2. **Config Server** does not directly update **Running beans**. The client process applies a refresh or is restarted. A refresh can be triggered externally, for example through Spring Cloud Bus.
3. **Config Server** does not own the **Credential lifecycle**. Encryption in Git does not issue, rotate, or revoke a credential.
4. **Config Server** does not coordinate a **Deployment rollout**. It does not decide when a candidate should receive traffic.

### Not a Live Update Feed

A Git push changes what a future lookup can see. For runtime updates, add Actuator to the client and deliberately expose and protect its `POST /actuator/refresh` endpoint. The refresh runs in the shipping process: it reloads configuration, publishes an `EnvironmentChangeEvent` with changed keys, and clears cached targets in refresh scope. A client pinned to the same Git commit does not get a new Git policy just because you call refresh.

The event lets Spring Cloud rebind eligible mutable `@ConfigurationProperties` beans. It does not reconstruct an immutable configuration-properties record such as `ShippingProperties`. Nor does it replace a value injected once into an ordinary singleton. `@RefreshScope` is for a bean that can be recreated: consumers hold a proxy, and the next call after eviction creates a new target using current settings. Annotating a configuration class does not automatically put all its beans in scope. Some resources are intentionally not refreshable, including `HikariDataSource` by default. For those, plan a restart rather than assuming every object can be rebound.

For a fleet, Spring Cloud Bus carries a refresh notification over a message broker. With Bus and Actuator configured, an authorized `POST /actuator/busrefresh` can trigger refresh across participating instances. It broadcasts the trigger, not one atomic snapshot of settings. Each instance reloads for itself, so quotes can differ during the transition. For the immutable pricing policy in this lab, restart against a pinned commit instead.

### Not a Secrets Manager

With HTTP Basic authentication, the client sends a username and password on the request; TLS protects them in transit. Add `org.springframework.boot:spring-boot-starter-security` on the server and use a `SecurityFilterChain` with `httpBasic` and `authorizeHttpRequests`. Authentication proves which client connected. Authorization decides which settings it can read. A straightforward production boundary is a separate server endpoint and repository per environment, with credentials accepted only in that environment. On a shared server, enforce the same boundary across every exposed configuration route, including alternate response formats. Protecting only one URL pattern leaves other ways to request the data.

Config Server can decrypt a property whose value starts with `{cipher}` when it serves the environment. With server-side key material configured, `POST /encrypt` takes plaintext and returns ciphertext; store it as a quoted value such as `"{cipher}..."` in `application.yml`. `POST /decrypt` accepts ciphertext and returns plaintext. Restrict those endpoints to administrators or keep them off the client-facing route. A successful lookup normally returns the decrypted value, so encrypting Git does not replace TLS, client authorization, or careful log handling. Keep the encryption key outside Git. Use a secrets manager when you need short-lived credentials, rotation, or revocation.

### Not a Deployment Controller

Config Server can serve yesterday's commit, but it cannot tell whether today's binary still works with it. If the binary requires a key introduced today, reverting settings alone can break startup. Record the build, profile, and configuration revision together so you can restore a combination you actually verified.

**Key points**
- Refresh is a client operation, and rebinding a mutable bean is different from recreating a scoped target.
- Authenticate the caller and authorize the requested environment; a profile is not a security boundary.
- Encryption protects stored values, not the entire credential lifecycle or the decrypted response.

## Putting It All Together

Raise staging's free-shipping threshold from `$50` to `$65`. A `$60` cart should still ship free on the existing instance but cost `$5.99` on the candidate. That difference is the behavior the rollout must verify.

```mermaid
flowchart LR
    Commit["Commit staging change"] --> Inspect["Inspect pinned commit"]
    Inspect --> Candidate["Start candidate"]
    Candidate --> Probe{"Quote matches policy?"}
    Probe -->|Yes| Promote["Promote candidate"]
    Probe -->|No| Hold["Keep existing instance"]
```

1. **Commit staging change** records the new threshold with a Git commit ID.
2. **Inspect pinned commit** checks the exact settings the candidate will request.
3. **Start candidate** runs the same code alongside the old instance with the new label.
4. **Quote matches policy?** tests the business result, including the effects of client-side precedence.
5. **Yes** leads to **Promote candidate**: route traffic to the verified policy.
6. **No** leads to **Keep existing instance** while you check the selected commit, profile, and local overrides.

Stop Config Server before editing its scratch working copy. Leave the original staging client on port `8080`.

```bash
git -C config-repo switch main
printf 'shipping:\n  free-over-cents: 6500\n' > config-repo/shipping-service-staging.yml
git -C config-repo add shipping-service-staging.yml
git -C config-repo -c user.name='Config Lab' \
  -c user.email='config-lab@example.test' commit -m 'Raise staging shipping threshold'
CONFIG_REPO_URI="file:$(pwd)/config-repo" mvn -pl config-server spring-boot:run
```

In a new terminal, check that `version` matches `candidate_revision` and the staging source supplies `6500`. Then start the candidate.

```bash
candidate_revision="$(git -C config-repo rev-parse main)"
curl -fsS "http://127.0.0.1:8888/shipping-service/staging/${candidate_revision}"

SERVER_PORT=8081 SPRING_PROFILES_ACTIVE=staging \
  SPRING_CLOUD_CONFIG_LABEL="$candidate_revision" \
  mvn -pl shipping-service spring-boot:run
```

```bash
curl -fsS 'http://127.0.0.1:8080/shipping-quote?subtotalCents=6000'
curl -fsS 'http://127.0.0.1:8081/shipping-quote?subtotalCents=6000'
```

The original returns `shippingCents: 0`; the candidate returns `shippingCents: 599`. Keep both the verified and rollback commits reachable in the hosted repository. Pinning is only useful when replicas can actually fetch the commit.

This design pays off when several services need reviewed settings and you need to reproduce what a deployment consumed. If one application already gets a small, versioned settings file from its deployment platform, adding another HTTP service and another startup dependency may not buy you enough.

**Key points**
- Pin a reachable commit and inspect its response before sending traffic.
- Verify a business result to catch mistakes the server response alone cannot reveal.
- Roll back to a verified application build and configuration commit together.
