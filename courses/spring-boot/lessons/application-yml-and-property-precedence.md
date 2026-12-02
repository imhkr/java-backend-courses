# application.yml and Property Precedence

The parcel API starts on port `8080` on your laptop and `9090` on staging. You try to move staging to `8181` by changing `server.port` in `application.yml`, rebuilding the JAR, and deploying it. The process still starts on `9090`. Where did that number come from, and what should you change next time?

The rebuilt JAR contains `8181`, but the staging launcher sets `SERVER_PORT=9090`. Spring Boot gives the environment variable priority over the packaged file, so changing the file does not change the staging port.

Once you know that, you can stop building a different JAR for each environment. You put defaults that make sense on a laptop in the JAR, give staging its own settings at launch, and use a one-off command-line argument when you need to start a second copy on the same machine.

The important shift is to stop asking which file Boot uses. Boot can read several files and several other inputs at once. Ask which inputs define the particular setting you care about, then identify which one Boot checks first.

**Property precedence is the order Spring Boot uses to choose the effective value for a named setting when more than one configuration source supplies it.**

## One Setting, Several Sources

A *property* is a named setting, such as `server.port`. A *property source* is a named collection of settings from one input, such as a file, the process environment, or command-line arguments. Spring’s `Environment` is the interface through which application code can look up those settings.

YAML is a text format that uses indentation to express structure. In `application.yml`, `port` nested under `server` becomes the dotted property name `server.port`. Another input can supply that same setting without using YAML. For example, an *environment variable* is a name and value supplied to the process when it starts; `SERVER_PORT` is the environment-variable form of `server.port`.

Consider a launch that supplies all four values in the diagram. A *packaged file* is inside the JAR; an *external file* stays on disk outside the JAR. The command-line argument is the first match, so Boot uses `9191`.

```mermaid
flowchart TD
    A["Look up server.port"] --> B["Command line: 9191"]
    B -->|"If absent"| C["Environment: 9090"]
    C -->|"If absent"| D["External application.yml: 8181"]
    D -->|"If absent"| E["Packaged application.yml: 8080"]
```
1. **Look up server.port** asks for one property, not for a winning file.
2. **Command line: 9191** supplies the first match in this example. Boot uses `9191` and does not need the lower values for this lookup.
3. **Environment: 9090** would supply the value if the command line did not define `server.port`. If the process environment did not supply it either, the lookup would continue.
4. **External application.yml: 8181** would win if neither launch-time input defined the setting. If the external file did not define it, the lookup would continue again.
5. **Packaged application.yml: 8080** is the last source shown. It supplies the application’s default when none of the higher sources shown defines the port.

That is a useful subset, not the entire Boot order. For a typical standalone launch, the relevant order from **highest to lowest** is:

| Source | Example for the same setting |
|---|---|
| Application command-line argument | `--server.port=9191` |
| Properties parsed from `SPRING_APPLICATION_JSON` | `{"server":{"port":9095}}` |
| JVM system property | `-Dserver.port=9092` |
| OS environment variable | `SERVER_PORT=9090` |
| Config data, including `application.yml` | `server.port` in a discovered file |

A *JVM system property* is a name and value in the Java process’s system-property collection. You can set one with `-D` before `-jar`. It is not an operating-system environment variable. *Config data* is Boot’s term for configuration loaded through its file and import mechanism. Boot also recognizes sources outside this table, including test-specific overrides. The table is a model for comparing the inputs you are likely to see in a launch command, not a list of every source Boot supports.

Inside config data, packaged files provide a baseline and external files can override it. A *profile* is a name for a selected runtime configuration, such as `staging`. With the default locations and one active profile, `application-staging.yml` overrides `application.yml` within each of the packaged and external groups. The external group comes after the packaged group: an external `application.yml` can therefore override even a packaged `application-staging.yml`. “Profile-specific wins” is not a rule you can apply without first looking at location.

Precedence is per property. If an external file supplies `server.port` and says nothing about `parcel.banner`, you can get the port from the external file and the banner from the packaged file. There is no need to copy an entire file just to change one setting. Structured values such as lists have an extra rule: do not assume Boot appends list entries across sources. For the scalar settings in this lesson, you can reason about each key independently.

**Key points**
- A higher-priority source wins only for the properties it supplies.
- For a typical launch, command-line arguments outrank JVM system properties, environment variables, and config files.
- An external base file can override a packaged profile-specific file.

## Run the Same JAR Four Ways

Start with a Maven Spring Boot 4.2.0 project that uses `spring-boot-starter-webmvc` and the Spring Boot Maven plugin. For the commands in this lesson, assume the plugin builds an executable JAR at `target/parcel-api.jar`. Run the commands from the project directory, and stop each process before starting the next. Keep the example ports free and clear any inherited settings for the two properties before comparing the runs.

Put this file at `src/main/resources/application.yml`. Maven copies resources into the build output, and the executable JAR carries them on the application’s *classpath*, the set of places Java uses to find application classes and resources.

```yaml
server:
  port: 8080

parcel:
  banner: "Parcel API"
```

Use two Java source files under `src/main/java/com/example/parcel`. The first is the entry point: `SpringApplication.run` prepares the environment and starts the application. `@SpringBootApplication` tells Boot to configure the application and discover Spring-managed components in this package and its subpackages.

```java
package com.example.parcel;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ParcelApplication {

    public static void main(String[] args) {
        SpringApplication.run(ParcelApplication.class, args);
    }
}
```

The second file exposes `GET /banner`. A *controller* is a Spring-managed object that handles HTTP requests. `@Value` asks Spring to resolve a property and pass its value to the constructor. This is *constructor injection*: the object receives the setting it needs when Spring creates it. The `${parcel.banner}` expression is a *placeholder*, a reference to a named property rather than the value itself.

```java
package com.example.parcel;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class BannerController {

    private final String banner;

    public BannerController(@Value("${parcel.banner}") String banner) {
        this.banner = banner;
    }

    @GetMapping("/banner")
    public String banner() {
        return this.banner;
    }
}
```

Use `@Value` here to make one scalar lookup visible. Boot already consumes `server.port` on your behalf; the controller does not have to read it. For a group of application settings that belong together, use the typed configuration approach taught in the next lesson rather than adding many separate placeholders to one constructor.

```mermaid
flowchart TD
    A["Same executable JAR"] --> B["Packaged defaults: 8080"]
    A --> C["External file: 8181"]
    A --> D["Environment override: 9090"]
    A --> E["Command-line override: 9191"]
```
1. **Same executable JAR** is built once and used for all four launches. Only the inputs at startup change.
2. **Packaged defaults: 8080** uses the built-in port when no higher source supplies a port.
3. **External file: 8181** leaves the JAR alone and supplies both a local port and a local banner.
4. **Environment override: 9090** keeps the external file but uses the process environment to change only the port.
5. **Command-line override: 9191** keeps both the file and the environment variable. The argument takes priority for the port; the banner still comes from the file.

Build and run the first version with no `application.yml` in the working directory and no other external config for the app:

```bash
mvn package
java -jar target/parcel-api.jar
```

From a second terminal, `curl -fsS http://localhost:8080/banner` should return `Parcel API`. The `-f` flag makes HTTP error responses fail the command, and `-sS` hides the progress meter while still showing errors.

Now stop the process and create `application.yml` in the project directory, not under `src/main/resources`. This is the external file. Do not rebuild the JAR.

```yaml
server:
  port: 8181

parcel:
  banner: "Parcel API on the local workstation"
```

Start the same JAR again with `java -jar target/parcel-api.jar`. This time, use `curl -fsS http://localhost:8181/banner`. The response should be `Parcel API on the local workstation`. That shows that Boot found the file on disk and used it instead of the packaged values for both properties.

Keep the external file for the next two launches. Run these commands one at a time, stopping the application between them:

```bash
SERVER_PORT=9090 java -jar target/parcel-api.jar
SERVER_PORT=9090 java -jar target/parcel-api.jar --server.port=9191
```

The first command supplies a process environment variable; `/banner` is on port `9090`. The second supplies the same variable and an application argument; `/banner` is on `9191`. Both responses still use the external banner. You changed the port without touching the file, the JAR, or the banner.

**Key points**
- `src/main/resources/application.yml` travels inside the JAR; the working-directory `application.yml` does not.
- `SERVER_PORT=9090` changes the port for that launch without changing the YAML.
- `--server.port=9191` wins over `SERVER_PORT=9090` when both are present.

## Under the Hood

Start at `SpringApplication.run(ParcelApplication.class, args)`. Boot needs an ordered view of configuration before it can decide what to configure or create objects that require settings. It prepares that view before the application context’s *refresh*, the startup phase that sets up the container and creates its regular singleton objects. A *singleton* here is one Spring-managed instance of a bean per container; a *bean* is an object the container creates or manages.

```mermaid
sequenceDiagram
    participant Boot as Boot
    participant Env as Environment
    participant Config as Config data
    participant Ctx as Context
    participant Bind as Binder
    Boot->>Env: Prepare ordered sources
    Boot->>Config: Process config data
    Config->>Env: Add YAML property sources
    Boot->>Ctx: Refresh with Environment
    Ctx->>Bind: Bind ServerProperties during onRefresh()
    Bind->>Env: Read server.port from adapted property sources
    Ctx->>Ctx: Create embedded Tomcat without opening the port
    Ctx->>Env: Resolve parcel.banner when creating BannerController
    Ctx->>Ctx: Start web server lifecycle during finishRefresh()
```
1. **Boot** prepares **Environment** with sources for values it can already see, such as command-line arguments, JVM system properties, and OS environment variables.
2. **Boot** triggers **Config data** processing during environment preparation. This is early enough for file settings to affect the rest of startup.
3. **Config data** adds YAML property sources to **Environment** in an order that reflects where the files came from and which documents apply.
4. **Boot** refreshes **Context** with the prepared **Environment** attached, so consumers can resolve values without reopening the files.
5. During `onRefresh()`, Boot obtains the server factory. This triggers binding of `ServerProperties`: **Binder** reads `server.port` through adapters over the environment’s property sources and converts it to a number.
6. **Context** creates embedded Tomcat during `onRefresh()`, without opening its listening port.
7. As ordinary singleton initialization proceeds, the bean factory resolves `parcel.banner` and passes it to the `BannerController` constructor. This lookup does not configure Tomcat.
8. During `finishRefresh()`, after ordinary singleton initialization, **Context** starts `WebServerStartStopLifecycle`, which starts the web server and opens the port.

### Build an ordered view of the inputs

`SpringApplication` prepares a `ConfigurableEnvironment`. Its `MutablePropertySources` holds an ordered collection of `PropertySource` objects, each of which knows how to answer questions about its own input. The JVM’s system properties and the process environment remain distinguishable sources. With Boot’s default command-line support enabled, arguments such as `--server.port=9191` contribute a command-line source. Among these three sources, the command-line input is searched before system properties, which are searched before the OS environment.

Boot publishes `ApplicationEnvironmentPreparedEvent` before refreshing the context. `EnvironmentPostProcessorApplicationListener` runs environment post-processors at this point. One of them, `ConfigDataEnvironmentPostProcessor`, handles config data. Doing this work now matters: configuration files can affect which beans are created, not just which values are injected after all the beans exist.

With the default search locations, Boot looks on the classpath and in locations relative to the *working directory*, the directory from which the process is started. That includes the current directory, its `config/` directory, and immediate child directories under that external `config/` directory. The working directory is not necessarily the directory containing the JAR. The sample command reads the project directory’s `application.yml` precisely because you launch it from that directory.

For standard YAML files, `YamlPropertySourceLoader` loads each YAML document as a property source. Boot flattens the nested mappings into dotted keys, so the nested `server` and `port` entries can be found as `server.port`. File-backed values can also carry *origin* information, such as the resource and the position of the value in that resource. That information is useful when two otherwise identical keys come from different files.

Boot applies the config data sources in precedence order. It does not rewrite `application.yml`, replace the complete contents of a lower file with a higher one, or copy every winning value into a single application settings map. Distinct sources let you both resolve a value and, when diagnosing a problem, find the input that supplied it.

### Resolve a value, then use it

When the context creates `BannerController`, Spring’s bean factory resolves the `@Value` constructor argument. The placeholder `${parcel.banner}` asks for the property named `parcel.banner`. `PropertySourcesPlaceholderConfigurer` participates in placeholder resolution in this Boot application, and Spring resolves the key against the environment. The lookup stops at the first available value in priority order. The chosen string is passed to the constructor and stored in the final field.

The web server takes a different path. Boot registers `ServerProperties` to hold server settings. Boot’s `Binder` binds values under the `server` prefix into that typed object. *Binding* means reading named settings and converting them into the fields or properties a Java object expects. An argument such as `--server.port=9191` carries text, but the server configuration needs a number. `Binder` selects the winning setting and converts it. It does not try `8080` from the packaged file if `9191` is replaced by a higher-priority value that cannot be converted.

The OS source can contribute to that binding even though `SERVER_PORT` does not look like YAML. Boot’s binding rules accept the environment-variable spelling of the logical property name. For environment-variable names, the general conversion is to replace dots with underscores, remove dashes, and uppercase the result. Thus `server.port` becomes `SERVER_PORT`, and `parcel.banner` becomes `PARCEL_BANNER`.

In this default embedded Tomcat application, the context creates the server during `onRefresh()` but removes its connectors at that stage. A *connector* is the server component that accepts network connections. Boot opens the port when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton creation. Finding or binding `server.port` does not itself open a socket.

These setup steps normally execute on the thread that calls `SpringApplication.run`, which is the `main` thread in the example. Once the port is open, Tomcat handles HTTP requests on request-processing threads. A request for `/banner` returns the field already stored in `BannerController`; it neither parses YAML nor resolves `parcel.banner` again. This is why file discovery affects startup, while a file edit does not change the next request to a running copy.

### See It Yourself

Use an early logging override to see Boot’s config data processing for the same launch that exercises precedence:

```bash
SERVER_PORT=9090 java -jar target/parcel-api.jar \
  --server.port=9191 \
  --logging.level.org.springframework.boot.context.config=TRACE
```

Look for the packaged resource and the external file among the config data messages. The trace helps answer “Did Boot load the file I expected?” It is not, by itself, proof that the file supplied the winning port. The port is decided when the sources are read for that key. Compare the server startup log with the requested `9191`, and check `/banner` on that port to verify that the external banner still applies.

If you want to watch the handoff in a debugger, set one breakpoint at `ConfigDataEnvironmentPostProcessor.postProcessEnvironment` and another in the `BannerController` constructor. At the first, inspect the environment’s property sources before and after the post-processor returns. At the second, inspect the constructor argument. This separates the moment Boot loads the file from the moment application code receives its value.

**Key points**
- Boot loads config data into an ordered environment before refreshing the context.
- Placeholder resolution supplies the banner; typed binding supplies the server port.
- The server opens its port during lifecycle startup, and the controller uses the banner already injected at startup.

## Diagnose the Winning Value

The common production mistake is to edit the lowest visible source. You open the repository, find `server.port: 8080`, change it, and get a clean build. But the deployment’s `SERVER_PORT=9090` remains present, so the new artifact behaves just like the old one. More releases do not change the order of the sources.

```mermaid
flowchart TD
    A["Unexpected effective port"] --> B["Check launch arguments and environment"]
    B -->|"Override found"| C["Fix the owning launch setting"]
    B -->|"No override found"| D["Check config locations and profiles"]
    D -->|"Expected file missing"| E["Fix the launch location"]
    D -->|"Expected file loaded"| F["Compare loaded config values"]
```
1. **Unexpected effective port** means the process listened on a port other than the one you expected. Confirm the observed port before editing anything.
2. **Check launch arguments and environment** means inspecting the inputs to the actual process, including any application argument, JSON setting, or JVM `-D` flag. Your interactive shell may not match what a service launcher supplies.
3. If **Override found** applies, **Fix the owning launch setting**. Change or remove the setting in the deployment that supplies it, rather than rebuilding the JAR to change a lower default.
4. If **No override found** applies, **Check config locations and profiles**. Confirm the process’s working directory, any explicit location options, and which profiles are active.
5. If **Expected file missing** applies, **Fix the launch location**. Put the file where Boot looks, correct the working directory, or explicitly add the deployment’s config directory.
6. If **Expected file loaded** applies, **Compare loaded config values**. A loaded file can still lose to another file, including one from an external or profile-specific location.

A launch command can also create the override you were trying to remove. In Java’s command syntax, the arguments after the JAR name belong to the application. A `-D` flag there does not set a JVM system property. In this example, the first command leaves the environment variable in control; the second really sets the system property and wins over the variable.

```bash
# Wrong: -D after the JAR name is passed to the application.
SERVER_PORT=9090 java -jar target/parcel-api.jar -Dserver.port=9092

# Right: -D before -jar sets a JVM system property.
SERVER_PORT=9090 java -Dserver.port=9092 -jar target/parcel-api.jar
```

The location options are another source of surprises. Suppose staging keeps its extra file at `/etc/parcel/application.yml`, but you still want the packaged file and standard locations to provide defaults. Use `spring.config.additional-location` to add a location. `spring.config.location` replaces the default search locations. For a directory, use the trailing slash so Boot can look for the standard config filenames in it. Set these options at launch; putting the option inside a file Boot does not yet know how to find cannot help it discover that file.

```bash
# Wrong when defaults must stay: replaces the default search locations.
java -jar target/parcel-api.jar \
  --spring.config.location=file:/etc/parcel/

# Right when defaults must stay: adds the deployment directory.
java -jar target/parcel-api.jar \
  --spring.config.additional-location=file:/etc/parcel/
```

If `parcel.banner` is absent from every source, the required placeholder in the controller fails to resolve and the app fails to start. That is useful: the app cannot serve a misleading banner while claiming it loaded the intended configuration. On the other hand, a wrongly selected but valid port can let startup finish successfully. In a deployment that sends a readiness probe, an HTTP check used to decide whether a copy can receive traffic, the probe can still fail if it targets a different port. During a rolling update, replacing old copies with new ones in batches, that mismatch can stall the rollout. If too few healthy copies remain at peak traffic, the problem becomes a capacity incident rather than just a wrong number in a log.

Do not respond to a precedence incident by dumping the entire environment into logs. It may contain credentials unrelated to the property in question. Identify the key, the source that won, and, when safe, the effective value. That is usually enough to make the fix without copying sensitive launch inputs into a permanent log.

**Key points**
- Fix the source that wins, not the first file that contains the key.
- Put `-D` before `-jar`; put application arguments such as `--server.port` after the JAR name.
- Use `spring.config.additional-location` to add a search location without discarding the defaults.

## What Property Precedence Is NOT

```mermaid
flowchart TD
    A["Per-key lookup"] --> B["Other keys can come from elsewhere"]
    C["Binding the selected port"] --> D["Invalid value can fail startup"]
    E["Startup-time loading and injection"] --> F["File edit does not update the existing controller"]
```
1. **Per-key lookup** selects a value from the ordered sources without choosing one file for the whole application.
2. **Binding the selected port** converts that value to a number. If conversion fails, startup can fail rather than falling back to another source.
3. **Startup-time loading and injection** give the controller its banner. Editing the YAML does not update that existing controller.

### Not a contest to pick one file

Staging can use the packaged banner, an external file’s settings for other keys, and the launcher’s port. An external file with one key does not erase other settings from the packaged file. Keep deployment overrides small: you should be able to tell which decisions belong to the deployment by reading the few properties it actually sets.

### Not fallback after a conversion error

Try the following with the example JAR and its valid packaged default. The first command is an intentional startup failure; Boot selects the command-line value and cannot convert it to a port number. The second gives Boot a valid override. To use the packaged default instead, remove the override and make sure no other higher source supplies the port.

```bash
# Wrong: the highest-priority value is present but not numeric.
java -jar target/parcel-api.jar --server.port=not-a-port

# Right: supply a valid port when you intend to override the default.
java -jar target/parcel-api.jar --server.port=9191
```

This distinction matters in incident reports. “The lower value did not work” is the wrong diagnosis. The lower value was never the selected input. Correct or remove the invalid one.

### Not live reconfiguration

If you edit the external banner while the process is running, the field in `BannerController` does not change. Restart the process with the revised configuration. A system that supports live updates needs an explicit policy for who reloads what and how different copies of the service stay consistent during the change. The default startup model is simpler: all of the example’s startup consumers read settings before serving traffic, and each copy keeps the values it was started with.

**Key points**
- The winner is chosen per scalar key, not per file.
- A present but invalid override is an error, not a request to try the next source.
- Editing a config file is not a substitute for restarting or rolling out a new process.

## Putting It All Together

For the parcel API, put safe defaults in the JAR. Set the staging port in the deployment that owns the staging network configuration. Use a command-line override for a temporary local launch, not as a second permanent definition of the staging port. Boot can resolve duplicates predictably, but a human still has to discover why the duplicates exist.

```mermaid
flowchart LR
    A["Packaged defaults"] --> B["Deployment overrides"]
    B --> C["Start one copy"]
    C --> D["Verify port and banner"]
    D -->|"Pass"| E["Continue rollout"]
    D -->|"Fail"| F["Find winning source"]
```
1. **Packaged defaults** supply `8080` and `Parcel API` so the artifact can run without a staging setup.
2. **Deployment overrides** supply only the keys staging owns, such as `SERVER_PORT=9090`.
3. **Start one copy** runs the same artifact with those deployment inputs before you replace more copies.
4. **Verify port and banner** checks the configured port by making a request and checks an application property through the response.
5. On **Pass**, **Continue rollout** once the new copy accepts traffic as expected.
6. On **Fail**, **Find winning source** before changing the artifact or retrying the rollout. A retry with identical inputs makes the same precedence decision.

To verify the staging example, run a check against the new process from a place that can reach it. For a local staging rehearsal with the packaged banner and `SERVER_PORT=9090`, the check is:

```bash
curl -fsS http://localhost:9090/banner
```

Expect `Parcel API` if staging does not override the banner. If the request fails, first distinguish “nothing is listening on `9090`” from “something answered but returned an HTTP error.” If it succeeds with the wrong banner, investigate `parcel.banner` as its own key. A correct port does not prove the rest of the configuration came from the expected source.

You now have a repeatable way to reason about the next surprise: spell out the logical property, identify the launch inputs and loaded files that define it, and start with the highest-priority candidate. Verify the result where it matters, in the running process, not just in the repository.

**Key points**
- Package defaults once and keep environment-specific overrides with the deployment that owns them.
- Verify an actual request against the new process before continuing a rollout.
- Diagnose configuration one key at a time, starting with the highest-priority input.
