# Environment Variables and Configuration

On your laptop, the `invoice-api` service lists invoices in pages of 50. In staging, support wants 100 per page. The first fix is to change `application.yml`, rebuild the image, and push a staging tag. Now there are two images. When a staging-only bug appears, you have to check whether the images differ in code as well as configuration.

Instead, give the application a default of 50 and tell Docker to start the staging container with `INVOICE_PAGE_SIZE=100`. A Docker image is the packaged application and its runtime files. The container is the instance Docker creates from that image. Both environments can now run the same image while supplying different values at container creation.

Then the service needs a partner API token. You could pass the token the same way you passed the page size, but operators routinely inspect container settings when diagnosing an outage. Keep the page size in the environment and deliver the token as a read-only file. Spring Boot can read that file at startup without putting the token in Docker’s environment settings.

During the next rollout, someone edits the staging environment file but restarts the existing container. It still serves pages of 100. The file was an input to container creation, not a file the application watches. Creating a replacement container applies the change without rebuilding the image.

**Externalized configuration is the practice of keeping deploy-specific values outside the application artifact and supplying them when you deploy or start the application.**

## One Image, Different Settings

An environment variable is a named string in a process’s environment. A process can receive variables at launch or set them while it runs. Docker lets you choose which variables the container’s initial process receives. Spring Boot reads those variables as one of several *property sources*: places it looks for configuration. Here, `INVOICE_PAGE_SIZE` supplies the Spring property `invoice.page-size`.

Keep three decisions separate: what default the application owns, what value the deployment supplies, and whether that value can safely appear in the container environment. A page size of 50 is a reasonable default. A page size of 100 is a staging decision. A production token is neither a default nor an ordinary deployment setting.

```mermaid
flowchart LR
    A["Invoice image"] --> B["Local container"]
    A --> C["Staging container"]
    B --> D["Page size 50"]
    C --> E["Page size 100"]
```

1. The **Invoice image** supplies the same code and packaged configuration to both the **Local container** and the **Staging container**. No environment-specific build is needed.
2. The **Local container** has no page-size override, so Spring Boot uses **Page size 50** from the packaged configuration.
3. The **Staging container** receives `INVOICE_PAGE_SIZE=100`, so Spring Boot uses **Page size 100** instead of the packaged default.

There are two precedence decisions, and they happen in different programs. *Precedence* is the rule for which value wins when more than one source supplies it. First, Docker decides what goes into the process environment: an explicit `--env` value can override an image’s `ENV` default. Later, Spring Boot decides whether that environment value beats other sources: for the sources used in this lesson, Spring command-line properties outrank OS environment variables, which outrank the packaged `application.yml`.

The shell is a third player, but it is not another Spring property source. `INVOICE_PAGE_SIZE=100 docker run …` makes the variable available to the Docker CLI process. It does not, on its own, put the variable into the container. Use `--env INVOICE_PAGE_SIZE` to ask the CLI to copy the value, or set it explicitly with `--env INVOICE_PAGE_SIZE=100`.

Prefer the explicit form in a deployment command when the value is not sensitive. A command that depends on an operator’s exported environment can behave differently in a terminal, a build job, and an automation account. Name-only forwarding is useful when that dependency is intentional, but check that the variable is set before running the command.

**Key points**
- Docker constructs the process environment; Spring Boot resolves the application’s properties.
- Put portable defaults in the application and deployment-specific overrides in the deployment.
- A host variable does not enter the container unless you pass it through.

## Build a Service That Rejects Bad Settings

The sample uses a Spring Boot 4.2.0 Maven project with `spring-boot-starter-webmvc`, Java 25, and the Spring Boot Maven plugin configured to produce an executable jar. Set Maven’s `build.finalName` to `invoice-api` so the built file is `target/invoice-api.jar`. The endpoint reports the configured page size; it does not query a database or expose the partner token.

Use a *configuration properties* class to group related settings under one prefix. Binding is the conversion from a property’s input representation, such as the string `100`, to the Java type the application needs, such as `int`. Give the class a constructor that rejects values the service cannot use. A bad deployment should fail at startup, not after its first expensive invoice query.

```mermaid
flowchart LR
    A["Packaged configuration"] --> C["Bind and validate invoice properties"]
    B["Deployment override"] --> C
    C -->|Conversion and validation succeed| D["Invoice controller"]
    C -->|Conversion or validation fails| E["Startup failure"]
```

1. **Packaged configuration** supplies the default.
2. If a **Deployment override** wins, the binder uses it instead of the default.
3. If **Conversion and validation succeed**, Spring injects the resulting `InvoiceProperties` bean into the **Invoice controller**.
4. If **Conversion or validation fails**, Spring reports **Startup failure**. Unparseable text fails before the constructor runs; an out-of-range integer is rejected by the constructor.

Create `src/main/resources/application.yml`. The canonical Spring property spelling uses lowercase words and a hyphen in `page-size`.

```yaml
invoice:
  page-size: 50
```

Place each Java type in its own file under `src/main/java/com/example/invoice/`. `@EnableConfigurationProperties` registers the settings type; the application class sits in the same package as the controller so component scanning finds it.

```java
package com.example.invoice;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(InvoiceProperties.class)
public class InvoiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(InvoiceApplication.class, args);
    }
}
```

```java
package com.example.invoice;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("invoice")
public record InvoiceProperties(int pageSize) {

    public InvoiceProperties {
        if (pageSize < 1 || pageSize > 200) { // Bound the work of one page.
            throw new IllegalArgumentException(
                    "invoice.page-size must be between 1 and 200");
        }
    }
}
```

```java
package com.example.invoice;

import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceController {

    private final InvoiceProperties properties;

    public InvoiceController(InvoiceProperties properties) {
        this.properties = properties;
    }

    @GetMapping("/invoices/settings")
    public Map<String, Integer> settings() {
        return Map.of("pageSize", properties.pageSize());
    }
}
```

A record gives this setting a fixed value for the life of the bean, the object Spring manages. Constructor injection makes that dependency explicit. The controller does not call `System.getenv()` on each request, and it does not need to know whether the winning value came from YAML or from the environment.

One spelling detail matters. Spring Boot’s documented conversion from a canonical property name to an environment variable replaces dots with underscores, removes hyphens, and uppercases the result. For `invoice.page-size`, the documented spelling is `INVOICE_PAGESIZE`. Boot’s system-environment lookup also accepts `INVOICE_PAGE_SIZE` for this property. The following YAML makes that deployment name explicit and keeps the fallback of 50; the placeholder is not required for direct binding:

```yaml
invoice:
  page-size: "${INVOICE_PAGE_SIZE:50}"
```

A placeholder asks Spring to resolve a named value; the part after the colon is the fallback when the name is absent. This lets the application expose the exact environment name the operators expect. Choose one spelling for deployment documentation. If you supply both, `INVOICE_PAGESIZE` can provide the property directly, so the lower-priority YAML placeholder need not be evaluated at all.

Build the jar, then copy it into a runtime image. `ENTRYPOINT` sets the executable and its fixed arguments. The JSON-array form passes arguments directly, without starting a shell to interpret them.

```dockerfile
FROM eclipse-temurin:25-jre
WORKDIR /app
COPY target/invoice-api.jar app.jar
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

```bash
mvn package
docker build -t invoice-api:lesson .
docker run --rm -d --name invoice-staging \
  -p 127.0.0.1:8080:8080 \
  --env INVOICE_PAGE_SIZE=100 \
  invoice-api:lesson
```

Once startup completes, `curl --fail --silent http://127.0.0.1:8080/invoices/settings` returns `{"pageSize":100}`. The publish option maps host port 8080 on the loopback interface to container port 8080, so this exercise does not make the endpoint reachable from another machine. The `--rm` option removes the container after it exits. Run `docker stop invoice-staging` before repeating examples that use its name or port.

**Key points**
- Bind configuration into a typed object once, then inject it where it is used.
- Reject values that would cause invalid or excessive work.
- Use an explicit placeholder to document the deployment variable name, and choose one spelling for operators.
- Keep the image independent of the deployment environment.

## Under the Hood

Start with `docker run --env INVOICE_PAGE_SIZE=100 invoice-api:lesson`. The name after `docker run` identifies the image, and `--env` supplies a container setting. The distinction matters: no one opens the jar or edits its YAML before starting Java.

```mermaid
sequenceDiagram
    participant CLI as CLI
    participant Engine as Engine
    participant Runtime as Runtime
    participant Java as Java
    participant Boot as Boot
    CLI->>Engine: Create container with env
    Engine-->>CLI: Return container ID
    CLI->>Engine: Start container
    Engine->>Runtime: Start with args and env
    Runtime->>Java: Exec Java with env
    Java->>Boot: Call SpringApplication.run
    Boot->>Java: Read process environment
    Java-->>Boot: Return environment map
    Boot->>Boot: Bind invoice settings
```

1. The **CLI** sends **Engine** a create request with the deployment override. **Engine** combines it with the image’s environment defaults and records the new container’s configuration.
2. **Engine** returns a container ID to the **CLI**. At this point, configuration exists, but the Java process does not.
3. The **CLI** asks **Engine** to start the created container. This is a separate operation, even though `docker run` does both in one command.
4. **Engine** passes startup configuration to **Runtime**, the software that prepares and launches the container process. It includes argument strings and environment entries.
5. **Runtime** starts **Java** as the configured executable and supplies its environment. The operating system provides those strings to the new process.
6. **Java** enters the application’s `main` method, which calls **Boot** through `SpringApplication.run`.
7. **Boot** prepares its property sources and asks **Java** for the process environment. **Java** exposes the environment as a map of strings, not as a connection back to Docker.
8. **Boot** resolves the input and binds it into the invoice settings. The constructor checks the converted value before the settings object is available to the controller.

### From the shell to the Java process

The shell first splits the command into arguments and performs its own expansions. The CLI receives `INVOICE_PAGE_SIZE=100` as the argument to `--env`. With `--env-file staging.env`, the CLI instead reads entries from the named file and includes them in the create request. The file lives on the machine running the CLI; it is not mounted into the container. This also matters when the CLI is connected to a remote Docker Engine.

On a Linux container, the runtime’s process configuration has separate lists for arguments and environment entries. The arguments for the sample entry point are `java`, `-jar`, and `/app/app.jar`. The environment contains an entry `INVOICE_PAGE_SIZE=100`. If you append `--invoice.page-size=150` after the image name in `docker run`, that becomes another argument, not another environment entry. Both reach Java, but Boot reads them through different property sources.

At the operating-system boundary, launching a new program supplies an argument vector and an environment vector. The environment vector contains strings in `NAME=value` form. With this entry point, Java is the initial application process, not a child of an entry-point shell. If Java launches a child process, that child can inherit the environment unless the caller changes it. A host shell’s later `export` cannot rewrite the environment already given to Java.

### From Java strings to a Spring bean

`System.getenv()` exposes the process environment as an unmodifiable `Map<String, String>`. Spring’s `ConfigurableEnvironment` holds an ordered collection of property sources, called `MutablePropertySources`. One source represents OS environment variables; others represent inputs such as application arguments and the configuration loaded from `application.yml`. Spring keeps those inputs separate, which is why it can apply precedence when values collide.

During application environment preparation, Spring Boot loads config data, including the packaged `application.yml`. Later, during application context startup, Boot’s `Binder` binds the `invoice` prefix to `InvoiceProperties`. With only `INVOICE_PAGE_SIZE=100` set, Boot finds `invoice.page-size` directly in the system environment and converts the string `100` to an `int`. The lower-priority YAML placeholder is not evaluated for this binding. The record constructor then accepts 100. If the string is `many`, conversion fails; if it is `500`, conversion succeeds and the constructor rejects it. Those failures point to different fixes.

For this application, binding happens on the startup thread as Spring creates the settings bean. The controller receives that bean during singleton creation. After those singletons are built, the embedded web server opens its listening port. A request-handling thread later calls `settings()` and reads the already-bound `int`. The request does not repeat the Docker lookup, YAML load, conversion, or validation.

### See It Yourself

Run the staging example again after stopping any existing container with that name. Wait for the application to finish starting, then display only the expected non-secret entry and query the endpoint:

```bash
docker inspect --format \
  '{{range .Config.Env}}{{println .}}{{end}}' invoice-staging \
  | awk '/^INVOICE_PAGE_SIZE=/'
curl --fail --silent http://127.0.0.1:8080/invoices/settings
```

The first command shows the container’s recorded value, `INVOICE_PAGE_SIZE=100`; the second shows the application’s effective page size, `{"pageSize":100}`. To see the layers disagree without either being broken, create a separate container on another port and add a Spring command-line property:

```bash
docker run --rm -d --name invoice-precedence \
  -p 127.0.0.1:8081:8080 \
  --env INVOICE_PAGE_SIZE=100 \
  invoice-api:lesson --invoice.page-size=150
curl --fail --silent --show-error --retry 20 --retry-all-errors --retry-delay 1 \
  http://127.0.0.1:8081/invoices/settings
```

After that instance starts, the endpoint returns `{"pageSize":150}` even though Docker still records `INVOICE_PAGE_SIZE=100`. To observe binding itself, set a debugger breakpoint in the `InvoiceProperties` constructor and start the application from your IDE with `INVOICE_PAGE_SIZE=100`. Inspect `pageSize` and the startup thread’s call stack. A request to the endpoint will not hit that breakpoint again.

**Key points**
- `docker run` creates a container and then starts it; Java receives its environment at process launch.
- Docker’s stored environment and Spring’s effective property value can differ.
- Boot resolves and converts inputs before the controller receives the settings bean.
- A constructor breakpoint shows binding; a request shows the already-bound result.

## Keep Configuration Safe Under Load

Use environment variables for small, non-sensitive runtime settings. A secret is a value that grants access, such as the partner billing API token. The issue with putting a secret in the environment is not that every user on the host can see it. It is that Docker stores the value in container configuration, authorized Docker users can inspect it, and application subprocesses can inherit it. Filtering the output of your own inspection command does not remove those paths.

```mermaid
flowchart LR
    A["Deployment value"] --> B{"Sensitive?"}
    B -->|No| C["Container environment"]
    B -->|Yes| D["Read-only secret file"]
    C --> E["Spring configuration"]
    D --> E
```

1. Classify the **Deployment value** at **Sensitive?** before choosing how to pass it. Credentials are sensitive, but so is confidential data that does not itself grant access.
2. On the **No** branch, a setting such as the invoice page size goes in the **Container environment**, which is convenient to set and inspect.
3. On the **Yes** branch, the token goes in a **Read-only secret file**, which avoids storing the token value in the container environment. Read-only prevents writes through the mount, not reads.
4. **Spring configuration** consumes both inputs. The page size comes from the environment, and Boot can make the file contents available to the component that needs the token.

The wrong path is to copy a token into the container environment. This example uses a host variable so the command does not contain the literal, but it still passes the value to Docker:

```bash
docker run --rm \
  --env BILLING_API_TOKEN \
  invoice-api:lesson # The token becomes container environment data.
```

For a file-based approach, assume your deployment process has already provisioned `/srv/invoice-secrets/billing.api-token` on the Docker host, with access restricted to the identities that need it. A *bind mount* makes an existing host path visible inside the container. Here the host directory becomes `/run/invoice-secrets` in the container. A *config tree* is Spring Boot’s way of reading files in a directory as property names and values: this file provides `billing.api-token`.

```bash
docker run --rm -d --name invoice-with-secret \
  --mount type=bind,src=/srv/invoice-secrets,dst=/run/invoice-secrets,readonly \
  --env SPRING_CONFIG_IMPORT=configtree:/run/invoice-secrets/ \
  --env INVOICE_PAGE_SIZE=100 \
  invoice-api:lesson
```

`SPRING_CONFIG_IMPORT` contains a location, not the token. The non-optional import makes a missing config tree an error. It does not guarantee that a particular token file exists or has usable contents. When you add the billing client, make the token a required input and reject missing or blank values without including the value in an exception. The example service does not need the credential and does not return it from the settings endpoint.

A mount is not an access-control system for the whole host. Anyone who can read the source file or access the container process with sufficient privileges may still obtain the token. Deploy with a runtime identity that can read the needed file and no broader set of credentials. Do not log all resolved properties to diagnose a single bad setting. Inspect the non-secret value you need, or log a sanitized error that names the missing property without printing its contents.

Validation protects against failures that look like capacity problems. If a real invoice endpoint uses the configured size as its query limit, raising it from 50 to 200 allows it to request up to four times as many rows. Under concurrent load, that can add database work, enlarge response bodies, and leave more objects waiting to be serialized. The constructor’s limit prevents a worse mistake; it does not prove that 200 is safe for every workload. Measure the write and read paths that share the database before raising the cap.

Start a candidate container with `INVOICE_PAGE_SIZE=many` and binding rejects it before the port opens. Use `500` and the constructor rejects it instead. With `--rm` and a foreground run, you can read the startup error directly:

```bash
docker run --rm --env INVOICE_PAGE_SIZE=many invoice-api:lesson
docker run --rm --env INVOICE_PAGE_SIZE=500 invoice-api:lesson
```

Do not add a silent fallback for either error. An absent override means “use the default”; a supplied invalid override means the deployment is wrong. In production, start the candidate separately, verify its configuration and readiness, then move traffic. The old container can keep serving while you correct a rejected deployment.

**Key points**
- Do not pass credentials through `--env` merely because they are easy to inject.
- A read-only config-tree mount separates secret contents from Docker environment settings.
- Reject invalid overrides at startup without logging sensitive values.
- Treat limits that change work per request as capacity settings.

## What Environment Variables Are NOT

Configuration changes become easier to diagnose once you distinguish what belongs to the image, what belongs to a container, and what belongs to a process. Those are different lifetimes, even when all three use the word “environment.”

```mermaid
flowchart LR
    A["Image build"] --> B["Container creation"]
    B --> C["Application start"]
    B --> D["Extra process"]
```

1. **Image build** packages files and establishes any image defaults. **Container creation** uses those defaults and records overrides for one container.
2. **Container creation** provides the settings used at **Application start**. Restarting that same container starts the application again with the recorded environment.
3. **Container creation** also supplies the starting environment for an **Extra process** launched with `docker exec`. An override for that process does not change the running application.

### Not a build argument

A Dockerfile `ARG` is a build input. It is available to eligible Dockerfile instructions during the build, not to the running Java process unless the build explicitly copies it into something that persists. For example, this bakes the chosen page size into the image’s environment defaults:

```dockerfile
FROM eclipse-temurin:25-jre
ARG INVOICE_PAGE_SIZE=50
ENV INVOICE_PAGE_SIZE=${INVOICE_PAGE_SIZE}
WORKDIR /app
COPY target/invoice-api.jar app.jar
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

An operator can still override that `ENV` at container creation, but building separate images with `--build-arg INVOICE_PAGE_SIZE=100` brings back the original problem: producing environment-specific artifacts for a runtime decision. Use the earlier Dockerfile without `ARG` or `ENV` for the page size. Do not treat build arguments as secret inputs, either; they are not designed to keep credentials out of build records or image metadata.

### Not a shell script

A Docker `--env-file` is a file of environment entries, not a script to source. Keep it to literal settings when you want the file to work predictably with `docker run`:

```bash
# staging.env
INVOICE_PAGE_SIZE=100
```

Writing `INVOICE_PAGE_SIZE=$STAGING_PAGE_SIZE` in that file does not ask `docker run --env-file` to expand the shell variable. It passes the literal text, which cannot bind to an integer. If your shell is supposed to perform the expansion, do it in the command and fail if the input is unset or empty:

```bash
docker run --rm \
  --env "INVOICE_PAGE_SIZE=${STAGING_PAGE_SIZE:?set STAGING_PAGE_SIZE}" \
  invoice-api:lesson
```

The quotes keep the expanded assignment together as one argument. This file format and command concern `docker run`; do not assume another tool that consumes a file named `.env` applies the same parsing rules.

### Not a live update channel

`docker exec` starts another process in an existing container. This command sets a variable for that extra process and proves only what that process sees:

```bash
docker exec --env INVOICE_PAGE_SIZE=150 invoice-staging \
  sh -c 'printf "%s\n" "$INVOICE_PAGE_SIZE"'
```

It prints `150`, but the staging endpoint still returns `{"pageSize":100}` if the application started with 100. Likewise, editing `staging.env` and running `docker restart` does not update the stored environment. Create a replacement with the changed file. If a setting genuinely needs to change without a restart, use a mechanism with explicit reload behavior and validation; mutating a file on disk alone does not update this record.

**Key points**
- Use build inputs to build the image and runtime inputs to configure an instance.
- Keep `docker run --env-file` entries literal; expand shell values explicitly when needed.
- `docker exec --env` affects the extra process, not the service.
- Recreate a container to apply changes to its environment.

## Putting It All Together

Promote the same tested image and change only deployment inputs. Suppose staging is serving with a page size of 100 and you want to raise it to 120. Create a candidate container on another local port, check its effective value, and only then replace the old instance or move routing to the candidate. Separate ports let both instances run during the check.

```mermaid
flowchart LR
    A["Tested image"] --> C["Candidate container"]
    B["Staging inputs"] --> C
    C --> D{"Startup and value correct?"}
    D -->|Yes| E["Move traffic"]
    D -->|No| F["Keep old container"]
```

1. The **Tested image** provides the code and packaged default for the **Candidate container**. Use the previously tested image, not a rebuild for this change.
2. **Staging inputs** supply the intended page size to the **Candidate container** at creation. In a deployment with a billing client, these inputs would also identify the secret mount.
3. The **Candidate container** goes through **Startup and value correct?**. Check that it starts and that the endpoint reports 120, not just that Docker reports a running process.
4. On **Yes**, **Move traffic** through the deployment’s routing mechanism after its normal readiness checks.
5. On **No**, **Keep old container** serving. Use the candidate’s startup error or effective value to fix the deployment inputs, then create another candidate.

Make the single change in `staging.env` and start a candidate. This example uses port 8082 so it can run alongside both earlier examples.

```bash
printf '%s\n' 'INVOICE_PAGE_SIZE=120' > staging.env
docker run --rm -d --name invoice-candidate \
  -p 127.0.0.1:8082:8080 \
  --env-file staging.env \
  invoice-api:lesson
```

After candidate startup, verify what the service actually uses:

```bash
curl --fail --silent --show-error \
  http://127.0.0.1:8082/invoices/settings
```

The expected response is `{"pageSize":120}`. If the endpoint never responds, check whether the candidate still exists. If it does, inspect its logs and stop it before reusing its name and port. If `--rm` already removed it, rerun it without `-d` to capture the startup output. If the port opens but the value is wrong, compare the recorded non-secret environment with the endpoint, then check for higher-priority application arguments or the direct property spelling `INVOICE_PAGESIZE`. That distinguishes an input delivery failure from a precedence mistake.

For a real release, record the image digest, the immutable identifier of the image contents, together with the revision of the non-secret deployment settings. If 120 passes startup checks but increases latency after the switch, restore the previous settings revision using the same tested image. Restarting with the same bad input is not a rollback, and reverting Java code is unnecessary when the change was only a page size.

**Key points**
- Promote the same image and version deployment settings separately.
- Verify the effective application value, not just the presence of an environment variable.
- Keep the previous instance serving until the candidate is ready.
- Roll back the configuration revision when configuration caused the regression.
