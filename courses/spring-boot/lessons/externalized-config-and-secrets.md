# Externalized Config and Secrets

The team that runs the invoice service has two jobs before Friday’s release: give production its own payment gateway address and replace a gateway token that expires next week. Neither change touches invoice logic. The team's current release process rebuilds the archive to change either value because it edits the packaged `application.yml`. Spring Boot can override both values at deployment, but an override does not remove the token already in the archive.

The address is inconvenient. The token is dangerous. Anyone who can download the archive can extract it, and removing it from the next build does not remove it from old artifacts or Git history.

The team keeps a harmless default address in the archive, supplies the real address through an environment variable, and mounts the token as a file that only the application can read. The same archive now runs in staging and production. A missing token stops startup instead of turning the first invoice into a failed gateway call.

That leaves one operational question: when the token file changes, does the running service use the new value? To answer it, you need to know where Spring Boot reads configuration, when it binds values to Java objects, and what the application keeps in memory.

**Externalized configuration means supplying settings outside the application artifact, with secrets delivered through a channel that restricts who can read them.**

## Decide What Goes Where

A setting is a value that changes how the application runs without changing its code. The gateway URL is a setting: it tells the invoice service where to send a request. A secret is a setting whose possession grants access or reveals protected information. The gateway token is a secret: the gateway accepts it as proof that the caller is allowed to act.

Put safe, useful defaults in the application archive. Put deployment-specific settings in the deployment configuration. Deliver secrets separately, for example through a read-only mount: a directory supplied to the process by its runtime with writes disallowed. The mount limits what the application can do to the files; access permissions and deployment controls determine who can read them.

```mermaid
flowchart LR
    Setting["Invoice setting"] --> Secret{"Does it grant access or reveal protected information?"}
    Secret -->|Yes| Mount["Restricted secret mount"]
    Secret -->|No| Varies{"Does it vary by deployment?"}
    Varies -->|Yes| Env["Deployment environment"]
    Varies -->|No| Archive["Application archive"]
```
1. **Invoice setting** is a value the service needs to run, such as the URL or token.
2. **Does it grant access or reveal protected information?** sends the gateway token down **Yes** because a reader could use it to authenticate. Other confidential values also follow **Yes**. A plain gateway URL follows **No**.
3. **Restricted secret mount** delivers the token without embedding it in source code, the archive, or an image layer. It still requires access control.
4. **Does it vary by deployment?** sends the real staging and production URLs down **Yes**, and a safe shared default down **No**.
5. **Deployment environment** supplies the current URL to the process. An environment variable is a named value a launcher passes to a process when it starts.
6. **Application archive** carries a fallback such as `https://gateway.invalid`. The reserved `.invalid` domain makes accidental use fail rather than reach a real gateway.

The wrong place for a token is the packaged application configuration. This example contains an inert string, but replacing it with a working credential would make the archive sensitive:

```yaml
invoice:
  gateway:
    base-url: "https://gateway.invalid"
    token: "example-only-do-not-use" # Wrong: a real token here ships in the archive.
```

Putting `${GATEWAY_TOKEN}` in the file would remove the literal from the archive: a placeholder asks Spring to resolve a value from another source. But the launch mechanism would still need to supply that environment variable safely. Environment variables keep secrets out of the archive; depending on the platform, they can still appear in process inspection, diagnostics, or child processes. Use a restricted mount when your platform supports it. Do not mistake either delivery mechanism for encryption or a guarantee against disclosure.

**Key points**
- Build one archive and supply deployment-specific values at launch.
- Keep working credentials out of source, build inputs, and application artifacts.
- Choose a delivery mechanism based on who can read the value, not just where it is written.

## Wire the Invoice Gateway

Spring Boot calls a directory of individual configuration files a *configuration tree*. The filenames and directories form property names, and the file contents supply the values. In this lesson, a file named `invoice.gateway.token` provides the property of that name. The filename is not secret; its contents are.

Use `spring-boot-starter` for the basic Boot application, `spring-boot-starter-restclient` for the HTTP client used below, and `spring-boot-starter-validation` for Jakarta Validation. Place this `application.yml` in `src/main/resources` so the default and the import travel with the archive:

```yaml
spring:
  config:
    import: "configtree:/run/secrets/invoice/"

invoice:
  gateway:
    base-url: "https://gateway.invalid"
```

The `configtree:` prefix tells Boot how to load the location. The trailing slash identifies a directory, not a YAML file. With no `optional:` prefix, the directory is required. That check does not guarantee that the directory contains the expected token file, so the Java settings also require a nonblank token. A deployment can set `INVOICE_GATEWAY_BASEURL` to override `invoice.gateway.base-url`: for this form of binding, replace dots with underscores, remove dashes, and uppercase the result. The dash in `base-url` disappears; it does not become an underscore.

```mermaid
flowchart LR
    Archive["application.yml"] --> Settings["Gateway settings"]
    Env["INVOICE_GATEWAY_BASEURL"] --> Settings
    File["invoice.gateway.token file"] --> Settings
    Settings --> Client["Gateway HTTP client"]
```
1. **application.yml** supplies the URL fallback and declares where Boot must look for the configuration tree.
2. **INVOICE_GATEWAY_BASEURL** supplies the deployment URL. When set, it wins over the packaged fallback for **Gateway settings**.
3. **invoice.gateway.token file** supplies the token to **Gateway settings** without putting its contents in the archive.
4. **Gateway settings** holds the bound URL and token and is validated before it is injected into the client.
5. **Gateway HTTP client** uses the URL to choose the destination and sends the token in an HTTP authorization header.

`@ConfigurationProperties` declares that a Java type represents a group of named settings. Boot binds the values under the declared prefix to the constructor arguments. The `@Validated` annotation asks Boot to apply the Jakarta Validation constraints shown here. Keep this class in its own `InvoiceGatewayProperties.java` file:

```java
package com.example.invoice;

import java.net.URI;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.validation.annotation.Validated;

@Validated
@ConfigurationProperties("invoice.gateway")
public final class InvoiceGatewayProperties {

    @NotNull
    private final URI baseUrl;

    @NotBlank
    private final String token;

    public InvoiceGatewayProperties(URI baseUrl, String token) {
        this.baseUrl = baseUrl;
        this.token = token;
    }

    public URI baseUrl() {
        return baseUrl;
    }

    public String token() {
        return token;
    }
}
```

This class deliberately does not generate a `toString()` containing its fields. A record would make the binding shorter, but its generated `toString()` would include the token unless you overrode it. Here, `@NotBlank` rejects missing or blank tokens; it does not check whether the provider accepts the value. Likewise, `@NotNull` does not require an HTTPS URL. Check the URL scheme and host before building the client: an authorization header must not be sent over plain HTTP, and a URI can be present without having a usable host.

```java
package com.example.invoice;

import java.net.URI;

import org.springframework.http.HttpHeaders;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public final class InvoiceGatewayClient {

    private final RestClient client;

    public InvoiceGatewayClient(
            RestClient.Builder builder, InvoiceGatewayProperties properties) {
        URI baseUrl = properties.baseUrl();
        if (!"https".equalsIgnoreCase(baseUrl.getScheme()) || baseUrl.getHost() == null) {
            throw new IllegalArgumentException("Invoice gateway requires an HTTPS URL with a host");
        }

        this.client = builder
                .baseUrl(baseUrl.toString())
                .defaultHeaders(headers -> headers.setBearerAuth(properties.token()))
                .build();
    }

    public void checkAuthorization() {
        client.get()
                .uri("/v1/account")
                .retrieve()
                .toBodilessEntity();
    }
}
```

This example assumes the provider accepts a bearer token and exposes an authenticated `GET /v1/account`. A bearer token authenticates whoever presents it; it does not prove the caller is the original recipient. `HttpHeaders.setBearerAuth` sets the `Authorization` header in the expected format. The constructor does not contact the provider. A malformed or absent value can fail locally at startup, but an expired or revoked token is only detected when the provider checks a request.

Register the settings explicitly and let Boot find the client component in the same package. Configure the build to retain constructor parameter names with `-parameters` if it does not already do so, because the binder needs those names to match the values.

```java
package com.example.invoice;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(InvoiceGatewayProperties.class)
public class InvoiceApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(InvoiceApplication.class, arguments);
    }
}
```

For a deployment using an externally provisioned Docker volume named `invoice-secrets`, a Compose service can use the same archive without placing the token in the Compose file. The runtime must present the volume so the application's process user can read the file. A read-only mount does not grant that permission by itself.

```yaml
services:
  invoice:
    image: invoice-service:1.4.0
    environment:
      INVOICE_GATEWAY_BASEURL: "https://gateway.production.example"
    volumes:
      - type: volume
        source: invoice-secrets
        target: /run/secrets/invoice
        read_only: true

volumes:
  invoice-secrets:
    external: true
```

Provision the volume and `invoice.gateway.token` before running `docker compose up -d`. The file-writing system should get the token from your credential store, write the exact token value without decoration, and restrict read access to the intended process user. Do not paste a working credential into a shell command to populate the volume. Replace the example URL and image with those for your deployment.

**Key points**
- Use `configtree:` for file-backed settings and keep required imports non-optional.
- Validate the expected property as well as requiring its directory.
- Bind once into a dedicated settings class and inject it through the client constructor.
- Local validation cannot tell you whether the gateway accepts a credential.

## Under the Hood

A *property source* is a named place Spring can look up a setting. The *environment* is Spring's ordered collection of those sources. It includes sources for system environment variables and Java system properties, not just the contents of `application.yml`. *Binding* is the later step that resolves names from those sources, converts values to Java types, and constructs the settings object.

```mermaid
sequenceDiagram
    participant Main as Main
    participant Boot as Boot
    participant Config as Config loader
    participant Bind as Binder
    participant Client as Client
    participant Caller as Application caller (not shown in code)
    Main->>Boot: SpringApplication.run
    Boot->>Config: Process config data during environment preparation
    Config->>Config: Load YAML then tree import
    Config->>Config: Add property sources to the environment
    Boot->>Bind: Bind settings during bean creation
    Bind->>Bind: Resolve and convert constructor arguments
    Bind->>Bind: Construct and validate settings
    Bind-->>Boot: Return validated settings
    Boot->>Client: Invoke constructor with builder and settings
    Client->>Client: Build RestClient with default authorization
    Caller->>Client: Later checkAuthorization() call
    Client->>Client: Send request with configured token
```
1. **Main** calls `SpringApplication.run`. **Boot** begins startup on the calling thread, which is normally `main`.
2. **Boot** prepares the environment and invokes environment post-processors, callbacks that can add or adjust property sources before application beans are created.
3. **Config loader** reads `application.yml`, finds the `spring.config.import` declaration, and resolves the `configtree:` location. Boot now knows where to find the token property.
4. **Config loader** adds the configuration-data property sources to the environment **Boot** will use. The deployment environment source is already available; adding config data does not make the packaged URL outrank it.
5. **Boot** creates the settings bean as part of building the application context, the container that creates application objects and wires their dependencies.
6. **Binder** resolves the URL and token, converts the URL text to a `URI`, constructs the settings instance, and validates it. A failure stops this creation path.
7. **Binder** hands the valid settings instance back to **Boot**.
8. **Boot** supplies that instance to **Client** through the constructor. The constructor builds the HTTP client with its base URL and default authorization header.
9. **Application caller** represents code not shown in the example. If that code later invokes `checkAuthorization()`, the call uses the already-built client. The shown `main` method does not make a gateway request.
10. **Client** sends the request with the configured token. It does not ask **Config loader** to read the YAML or rebind the file for this request.

### From YAML to property sources

`SpringApplication` prepares a `ConfigurableEnvironment`. Its `MutablePropertySources` holds an ordered collection of `PropertySource` objects. A property source can answer a lookup without every property being copied into one giant map. Keeping the sources separate also lets Boot retain information about where a setting came from, which helps diagnose an override.

`ConfigDataEnvironmentPostProcessor` processes configuration data while this environment is being prepared. Boot uses `YamlPropertySourceLoader` for YAML documents. The nested YAML key `invoice.gateway.base-url` becomes a property name Spring can look up. Boot processes imports declared in the document as part of loading configuration data; that work is not performed by the gateway client or by scanning application components.

For `configtree:`, `ConfigTreeConfigDataLocationResolver` resolves the directory, and `ConfigTreeConfigDataLoader` loads it as configuration data backed by `ConfigTreePropertySource`. The tree maps property names to files. Reading the token from that source gives the binder the content of `invoice.gateway.token`, rather than the filename or a path string. A required directory missing at this point fails early, before the settings bean is created.

For the sources in this example, the deployment environment outranks config data. An imported document can override the document that declares the import, but that rule does not promote it above the process environment. For example, an `INVOICE_GATEWAY_TOKEN` variable can shadow the mounted token. This is why secret delivery needs an ownership rule: use one source for the token rather than trusting your team to remember which of two values wins.

### From sources to a configured client

`@EnableConfigurationProperties` registers `InvoiceGatewayProperties` with the container. The configuration-properties binding infrastructure uses Boot's `Binder` to bind the prefix `invoice.gateway`. The binder uses *relaxed binding*, the rules that let related name forms represent the same setting: `base-url` in YAML, `BASEURL` in the environment variable, and `baseUrl` in Java. The binder looks up the property, converts the value to the target type where needed, and uses the constructor to create the instance. Validation checks the resulting values before the instance is supplied to its dependent client.

In this application, the settings object and `InvoiceGatewayClient` are singletons: the container creates and shares one instance of each. They are created during startup, without requiring any request threads. The settings object holds a `URI` and a `String`; the configured `RestClient` also retains the authorization value as a default header. That is the cost of making the client ready to use: the token stays in process memory. A file mount does not protect it from someone who can inspect that memory.

`RestClient` makes the application call synchronously. The caller waits for the HTTP result; the underlying transport handles its I/O according to its own implementation. The caller may run on a different thread from startup, but the thread does not start a new round of configuration loading. Updating the mount, by itself, cannot change the settings object or the default header on the existing client.

### See It Yourself

In a disposable environment with no working credentials, enable trace logging for the configuration-data package. Set a breakpoint in the `InvoiceGatewayProperties` constructor, then in the `InvoiceGatewayClient` constructor. The configuration load appears in the logs before either breakpoint is reached.

```bash
LOGGING_LEVEL_ORG_SPRINGFRAMEWORK_BOOT_CONTEXT_CONFIG=TRACE \
INVOICE_GATEWAY_BASEURL=https://gateway.trace.example \
java -jar target/invoice-service.jar
```

Use a mounted file containing a harmless token value. At the first breakpoint, inspect `baseUrl`; it should be `https://gateway.trace.example`, not the archive default. Remove the override and repeat to see the fallback. In the same disposable environment, leave the mount directory present but omit the token file, with no token override: loading the location can succeed, but settings validation must fail. Run once more without the directory to see the earlier import failure. Do not use a production token for this exercise or enable broad request logging to check the header.

**Key points**
- Boot loads configuration data into ordered property sources before creating the client.
- The binder resolves names, converts values, constructs the settings object, and validates it.
- The client retains the startup credential; requests do not reread configuration.
- Test a missing location separately from a missing property within that location.

## Rotate Without Surprises

*Rotation* is the act of replacing a credential and retiring the old one. With this client, a safe rotation usually includes a *rolling replacement*: you replace running instances in batches rather than stopping them all at once. Updating the file prepares the next process. It does not repair the credentials already stored in the current one.

```mermaid
flowchart LR
    New["Issue new token"] --> Mount["Publish updated mount"]
    Mount --> Roll["Replace instances in batches"]
    Roll --> Check{"New instances authenticate with the replacement token?"}
    Check -->|Yes| Drain["Drain old instances"]
    Drain --> Revoke["Revoke old token"]
    Check -->|No| Stop["Pause and investigate"]
```
1. **Issue new token** creates a second credential before retiring the first, if the gateway supports overlapping validity.
2. **Publish updated mount** makes the new credential available to processes that will start next.
3. **Replace instances in batches** allows new and old processes to serve while the replacement advances.
4. **New instances authenticate with the replacement token?** checks actual gateway authentication through a harmless operation. Before treating success as proof of rotation, rule out the old token winning through an override, or confirm the credential identity through the provider if it exposes that information.
5. **Drain old instances** follows **Yes** once replacements are verified. Stop sending new work to the old processes and let in-flight operations finish within the deployment's grace period.
6. **Revoke old token** removes the old credential after the last process using it has drained. It cannot be your rollback credential after this point.
7. **Pause and investigate** follows **No**. Keep working instances on the old token while you check the new file, property precedence, and the provider's credential state.

If the provider allows only one active token, that overlap is unavailable. Plan a coordinated cutover with its own availability risk rather than promising an uninterrupted rollout. If the old token is stolen, revoke it as soon as your incident process calls for it; protecting the service may require taking the outage rather than preserving the overlap.

A syntactically valid but wrong token can take down every instance while all processes look healthy. A common failure is an old environment variable shadowing the new file. Another is revoking the old token while some instances are still using it. Under load, retrying each authentication rejection multiplies outbound calls and keeps callers waiting for an outcome that will not change. Treat a provider's `401 Unauthorized` for invalid credentials as a configuration or credential incident, not as a transient transport failure.

Use a bounded verification call during rollout and watch gateway authentication failures by deployment revision. Do not attach an upstream authentication call to every liveness probe. A liveness probe asks whether the process should be restarted; restarting healthy processes because a shared provider is down can make an incident worse. Keep the amount of verification traffic small and make success meaningful: it must reach the intended provider using the replacement credential.

Avoid logging either the token or the authorization header. Log an allowlisted set of facts instead, such as whether the credential is present. A token fingerprint is not necessary to diagnose most startup problems; deployment metadata can tell you which secret revision was intended without deriving anything from the token.

```java
package com.example.invoice;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class InvoiceConfigDiagnostics {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(InvoiceConfigDiagnostics.class);

    private InvoiceConfigDiagnostics() {
    }

    public static void logWrongWay(InvoiceGatewayProperties properties) {
        LOGGER.info("Invoice gateway token={}", properties.token()); // Wrong: writes the secret.
    }

    public static void logPresence(InvoiceGatewayProperties properties) {
        LOGGER.info("Invoice gateway token configured={}",
                !properties.token().isBlank()); // Right: writes only a boolean.
    }
}
```

If the `INFO` event is emitted, the wrong method puts the token in the event; any sink that receives the unredacted event can expose it. Deleting the line from the next build leaves copies in log storage and backups. If a real credential is exposed, revoke or rotate it, then follow your incident process for containing the copies. The correct method can confirm that binding produced a nonblank value, but it cannot confirm the right value won. Use the deployment's secret revision and a successful authorization check for that.

**Key points**
- Publishing a new file and replacing the processes that use it are separate steps.
- Keep old and new credentials valid during a rolling rollout when the provider allows it.
- Verify authentication before draining old instances and revoking the old credential.
- Diagnose with deployment metadata and status codes, never with token values.

## What Externalized Config and Secrets Is NOT

```mermaid
flowchart LR
    Change["Invoice service configuration"] --> Release["Deployment supplies values"]
    Change --> Access["File permissions and runtime policy restrict mount access"]
    Change --> Startup["Startup binds client settings"]
```
1. **Invoice service configuration** shows three separate decisions in this example: where values come from, who can read the mounted files, and when the client is configured. Externalizing a value settles only the first question.
2. **Deployment supplies values** means a deployer can choose a URL or mount a token without rebuilding the archive. It does not mean a profile is a secure storage system.
3. **File permissions and runtime policy restrict mount access** means filesystem permissions and runtime policy determine who can read the mounted credential. Spring binding is not a security boundary.
4. **Startup binds client settings** means Boot uses the supplied values to construct a client. It does not establish a subscription to future changes.

### Not a Profile Strategy

A profile is a name Spring uses to select configuration or application components. A production profile can choose a production-specific behavior, but a packaged `application-prod.yml` remains part of the archive. Anyone who can extract that archive can read the file whether or not the profile is active. Do not keep a production token there. Use profiles for meaningful differences in behavior and external sources for values the deployment owns.

### Not a Secret Manager

A secret manager issues or stores credentials and controls access to them, often providing audit records and rotation mechanisms. A configuration tree describes how Boot reads values after another system delivers files. It does not authenticate the application to a credential store, issue short-lived tokens, or rotate them. A plain mounted file is a reasonable fit when a trusted runtime already supplies it. If the application itself needs to renew leased credentials during operation, choose an integration designed for that lifetime rather than adding a second static copy of the token.

### Not Live Reload

Changing a deployment definition, an environment variable in your terminal, or a file on disk does not reconstruct a running singleton. In this example the client even has its own copy of the configured authorization header. An application that genuinely needs live credential changes must define who obtains the new credential, how a new value becomes visible to concurrent callers, and how old credentials remain valid for in-flight work. For a service that can roll instances safely, replacement is easier to observe and reason about than a custom file watcher.

**Key points**
- Profiles select configuration; they do not hide values in the archive.
- A configuration tree reads delivered values; it does not manage credentials.
- Startup binding and live credential refresh are different designs.

## Putting It All Together

The invoice service now has a clear contract. The archive carries a safe fallback URL and declares a required mount. The deployment provides the actual URL. The secret delivery system supplies the token file. Boot assembles and validates those inputs before constructing the gateway client. A working startup proves the credential was present and the URL passed local checks, not that the gateway will accept the configured combination.

```mermaid
flowchart TD
    Run["Start candidate instance"] --> Import{"Required mount loads?"}
    Import -->|No| Mount["Fix mount path or availability"]
    Import -->|Yes| Valid{"Settings and URL checks pass?"}
    Valid -->|No| Settings["Fix file or deployment values"]
    Valid -->|Yes| Auth{"Gateway accepts request?"}
    Auth -->|No| Check["Check destination and credential"]
    Auth -->|Yes| Release["Continue rollout"]
```
1. **Start candidate instance** runs the same archive with the target deployment's environment and mount.
2. **Required mount loads?** checks whether Boot can load the declared configuration location. **No** leads to **Fix mount path or availability**: check the deployment mount and the runtime's access to the location.
3. **Settings and URL checks pass?** follows **Yes**. Boot must bind a nonblank token, and the client must accept the URL. **No** leads to **Fix file or deployment values**: check the filename, readability, and URL override without printing values that may be secret.
4. **Gateway accepts request?** follows **Yes**. Use a harmless authenticated request to verify that the destination and credential work together. **No** leads to **Check destination and credential**: inspect the expected provider, deployment revision, and response status before retrying or restarting.
5. **Continue rollout** follows **Yes**. Proceed in batches and retire the previous credential only after its users are gone.

Keep one rule for changing the system: change the archive when behavior changes, and change deployment inputs when the environment or credentials change. Give the deployment owner a way to verify each boundary independently. A missing mount is not a bad token, a startup success is not a gateway success, and a replaced file is not a replaced client.

**Key points**
- Keep the archive reusable, the deployment values explicit, and the credential channel separate.
- Check mount loading, local validation, and remote authentication as separate steps.
- Replace instances to apply secret changes unless you have deliberately designed live refresh.
