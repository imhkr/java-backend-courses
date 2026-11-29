# Creating Your First Boot Application

The first Boot project most developers create is a throwaway. They click through start.spring.io, accept every default, open the ZIP, see a "Hello World" response, and move on. Six months later they are maintaining a service whose skeleton they never read.

That skeleton contains a surprising number of decisions. Which Java version the build targets. Which plugin turns your code into a runnable JAR. Where tests look for configuration. Why there is a `mvnw` script you never asked for.

This lesson builds a small but real service, a task tracker API, from the generator to a running JAR. Along the way it explains every generated file, adds a controller, a service, configuration, and a test, and shows the commands you will use daily. By the end you should be able to recreate the project from memory, which is the real test of understanding it.

## Generating the project

**start.spring.io (the Spring Initializr) is a web service that generates a ready-to-build Boot project skeleton from a few choices: build tool, language, Boot version, Java version, coordinates, and dependencies.**

Choose these options:

**Project:** Maven. Gradle works equally well; this course uses Maven for examples.

**Language:** Java.

**Spring Boot:** the latest 4.1.x release. Avoid SNAPSHOT and milestone versions for anything you plan to keep.

**Group / Artifact:** `com.example` and `tasks`. The package name becomes `com.example.tasks`.

**Packaging:** Jar. War is only for deployment into an external servlet container.

**Java:** 25.

**Dependencies:** Spring Web (which adds `spring-boot-starter-webmvc`), Validation, and Actuator.

Click Generate and unzip. The same generator is available inside IntelliJ IDEA (New Project, Spring Boot), VS Code (Spring Initializr extension), and from the command line:

```text
$ curl -s https://start.spring.io/starter.zip \
    -d type=maven-project -d language=java \
    -d javaVersion=25 -d groupId=com.example -d artifactId=tasks \
    -d dependencies=web,validation,actuator -o tasks.zip
$ unzip -q tasks.zip -d tasks && cd tasks
```

Omitting `bootVersion` gives you the current default release.

> **Tip:** Keep the `curl` command in your team's wiki. It documents exactly how a service was bootstrapped and makes new services consistent without a shared template repository that rots.

## What you get

```text
tasks/
├── .mvn/wrapper/maven-wrapper.properties
├── mvnw
├── mvnw.cmd
├── pom.xml
└── src/
    ├── main/
    │   ├── java/com/example/tasks/TasksApplication.java
    │   └── resources/
    │       ├── application.properties
    │       ├── static/
    │       └── templates/
    └── test/
        └── java/com/example/tasks/TasksApplicationTests.java
```

**Maven wrapper (`mvnw`, `.mvn/`)**
A script that downloads a pinned Maven version on first use. Everyone, including CI, builds with the same Maven without installing it. Commit these files.

**`pom.xml`**
The build definition: parent, Java version, starters, and the Boot plugin. Explained in the next section.

**`TasksApplication.java`**
The entry point, annotated with `@SpringBootApplication`. Its package is the root of component scanning.

**`application.properties`**
Configuration. Rename it to `application.yml`; Boot reads both formats, and this course uses YAML.

**`static/` and `templates/`**
For static web assets and server-side templates. A pure JSON API can delete them.

**`TasksApplicationTests.java`**
A single test that starts the whole application context. It looks trivial but catches a large class of wiring errors.

## Reading the pom.xml

Here is the generated build file, trimmed of name and description:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.1.0</version> <!-- whatever 4.1.x the generator picked -->
    <relativePath/>
  </parent>

  <groupId>com.example</groupId>
  <artifactId>tasks</artifactId>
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
      <artifactId>spring-boot-starter-validation</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>

    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc-test</artifactId>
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

Four things in this file do most of the work.

The **parent** inherits dependency management for hundreds of libraries, sensible plugin configuration, UTF-8 encoding, and resource filtering. It is why no dependency below has a `<version>`.

The **`java.version` property** sets the compiler release level. Change it here, not in a separately configured compiler plugin.

The **starters** each bring a coherent capability. `spring-boot-starter-webmvc` brings Spring MVC, embedded Tomcat, and Jackson 3. Boot 4 splits test support by feature too, so the generator adds a matching test starter for each feature starter, such as `spring-boot-starter-webmvc-test`, which brings JUnit Jupiter, AssertJ, Mockito, Spring's test support, and the `@WebMvcTest` slice. (The generator also adds `-test` companions for validation and actuator; they are omitted above for brevity.)

The **`spring-boot-maven-plugin`** repackages the normal JAR into an executable "fat" JAR containing your classes, every dependency, and a launcher. It also provides `spring-boot:run`.

> **Note:** If your company has its own parent POM, you cannot also inherit from `spring-boot-starter-parent`. Import the `spring-boot-dependencies` BOM in `<dependencyManagement>` with `<scope>import</scope>` instead, and configure the Boot plugin explicitly.

## How a request flows through the app

Before adding code, here is what you are building.

```mermaid
sequenceDiagram
    participant C as curl
    participant T as Embedded Tomcat
    participant D as DispatcherServlet
    participant TC as TaskController
    participant TS as TaskService
    C->>T: POST /tasks {"title":"Write docs"}
    T->>D: HTTP request
    D->>TC: bind JSON to CreateTask, validate
    TC->>TS: create(title)
    TS-->>TC: Task record
    TC-->>D: 201 Created + Task
    D-->>C: JSON response
```

The sequence shows that your code only appears in the last two hops; Tomcat, the dispatcher, JSON binding, and validation are all configured by Boot.

## Writing the service

Start with the entry point exactly as generated:

```java
package com.example.tasks;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class TasksApplication {

    public static void main(String[] args) {
        SpringApplication.run(TasksApplication.class, args);
    }
}
```

The domain model and request type are records. Validation annotations come from Jakarta Bean Validation, so the imports are `jakarta.validation.*`.

```java
package com.example.tasks;

import java.time.Instant;

public record Task(long id, String title, boolean done, Instant createdAt) {

    Task markDone() {
        return new Task(id, title, true, createdAt);
    }
}
```

```java
package com.example.tasks;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

public record CreateTask(@NotBlank @Size(max = 120) String title) {}
```

Settings belong in a typed properties record rather than scattered `@Value` strings:

```java
package com.example.tasks;

import jakarta.validation.constraints.Positive;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.validation.annotation.Validated;

@Validated
@ConfigurationProperties(prefix = "tasks")
public record TaskProperties(@Positive int maxOpen) {}
```

The service keeps tasks in memory. A later chapter replaces this with Spring Data.

```java
package com.example.tasks;

import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

@Service
@EnableConfigurationProperties(TaskProperties.class)
public class TaskService {

    private final Map<Long, Task> tasks = new ConcurrentHashMap<>();
    private final AtomicLong ids = new AtomicLong();
    private final TaskProperties properties;

    public TaskService(TaskProperties properties) {
        this.properties = properties;
    }

    public Task create(String title) {
        long open = tasks.values().stream().filter(t -> !t.done()).count();
        if (open >= properties.maxOpen()) {
            throw new IllegalStateException("Too many open tasks: " + open);
        }
        var task = new Task(ids.incrementAndGet(), title, false, Instant.now());
        tasks.put(task.id(), task);
        return task;
    }

    public List<Task> findAll() {
        return List.copyOf(tasks.values());
    }

    public Optional<Task> complete(long id) {
        return Optional.ofNullable(tasks.computeIfPresent(id, (k, t) -> t.markDone()));
    }
}
```

The controller translates HTTP into service calls:

```java
package com.example.tasks;

import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

@RestController
@RequestMapping("/tasks")
public class TaskController {

    private final TaskService service;

    public TaskController(TaskService service) {
        this.service = service;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public Task create(@Valid @RequestBody CreateTask request) {
        return service.create(request.title());
    }

    @GetMapping
    public List<Task> all() {
        return service.findAll();
    }

    @PutMapping("/{id}/done")
    public ResponseEntity<Task> complete(@PathVariable long id) {
        return ResponseEntity.of(service.complete(id));
    }

    @ExceptionHandler(IllegalStateException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public String tooMany(IllegalStateException ex) {
        return ex.getMessage();
    }
}
```

Replace `application.properties` with `src/main/resources/application.yml`:

```yaml
spring:
  application:
    name: tasks
server:
  port: 8080
  shutdown: graceful
tasks:
  max-open: 3
management:
  endpoints:
    web:
      exposure:
        include: health,info
```

Note the relaxed binding: `max-open` in YAML binds to the `maxOpen` record component.

## Running it

During development, run from the project directory:

```text
$ ./mvnw spring-boot:run
...
 :: Spring Boot ::                (v4.1.0)
INFO  com.example.tasks.TasksApplication : Starting TasksApplication using Java 25
INFO  o.s.boot.tomcat.TomcatWebServer    : Tomcat started on port 8080 (http) with context path '/'
INFO  com.example.tasks.TasksApplication : Started TasksApplication in 1.21 seconds
```

Exercise the API:

```text
$ curl -s -X POST localhost:8080/tasks -H 'Content-Type: application/json' -d '{"title":"Write docs"}'
{"id":1,"title":"Write docs","done":false,"createdAt":"2026-11-25T11:20:41.337Z"}

$ curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:8080/tasks \
    -H 'Content-Type: application/json' -d '{"title":""}'
400

$ curl -s -X PUT localhost:8080/tasks/1/done
{"id":1,"title":"Write docs","done":true,"createdAt":"2026-11-25T11:20:41.337Z"}

$ curl -s localhost:8080/actuator/health
{"groups":["liveness","readiness"],"status":"UP"}
```

Boot 4 enables the liveness and readiness probe groups by default, which is why they appear in the health response.

For anything beyond your laptop, build the executable JAR and run it with plain Java:

```text
$ ./mvnw clean package
$ java -jar target/tasks-0.0.1-SNAPSHOT.jar --tasks.max-open=10 --server.port=9090
```

The command-line arguments override `application.yml`, which is how the same artifact runs in every environment with different settings.

> **Warning:** Running the app from your IDE's "Run main" button and running `java -jar` are not identical. The IDE uses its own classpath and may include test or provided dependencies. Run the packaged JAR at least once before you ship, ideally in CI.

## Testing it

The generated context test is worth keeping. Add a focused unit test for the service, which needs no Spring at all:

```java
package com.example.tasks;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class TaskServiceTest {

    @Test
    void rejectsTasksBeyondTheOpenLimit() {
        var service = new TaskService(new TaskProperties(2));
        service.create("a");
        service.create("b");

        assertThatThrownBy(() -> service.create("c"))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Too many open tasks");
    }

    @Test
    void completingFreesASlot() {
        var service = new TaskService(new TaskProperties(1));
        var first = service.create("a");

        assertThat(service.complete(first.id())).get().extracting(Task::done).isEqualTo(true);
        assertThat(service.create("b").title()).isEqualTo("b");
    }
}
```

```java
package com.example.tasks;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest
class TasksApplicationTests {

    @Test
    void contextLoads() {
    }
}
```

```text
$ ./mvnw test
[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0
[INFO] BUILD SUCCESS
```

The `contextLoads` test fails if a bean cannot be created, a property fails validation (try `max-open: 0`), or two beans conflict. It is cheap insurance.

> **Interview:** "Why does constructor injection make testing easier?" Because the class is an ordinary Java object. `TaskServiceTest` builds `TaskService` with `new` and a record, with no Spring context, reflection, or mocks, and it runs in milliseconds.

## Mistakes to avoid on day one

**Putting the main class in a sub-package**
If `TasksApplication` lives in `com.example.tasks.app`, the controller in `com.example.tasks` is never scanned and every request returns 404. Keep the main class at the root package.

**Using `@Value` for structured settings**
`@Value("${tasks.max-open}")` works but has no validation, no type safety for groups of settings, and no IDE metadata. Prefer `@ConfigurationProperties` records.

**Committing secrets to `application.yml`**
Put credentials in environment variables or a secret store and reference them, for example `password: ${DB_PASSWORD}`.

**Adding starters you do not use**
Each one adds auto-configuration, startup time, and dependencies to patch. Start small; the generator makes adding starters later trivial.

## Summary

A Boot project from start.spring.io is small but deliberate: a wrapper for reproducible builds, a parent POM for version management, modular starters such as `spring-boot-starter-webmvc` with matching test starters, the Boot Maven plugin for executable JARs, and a root-package main class that anchors component scanning. Each file exists for a reason, and you should be able to explain all of them.

On top of that skeleton you added a typical service shape: records for data, a validated `@ConfigurationProperties` record for settings, a constructor-injected service, a controller, YAML configuration, and two kinds of tests. You ran it with `spring-boot:run` during development and as `java -jar` with command-line overrides for deployment. The next chapter opens up the machinery behind all of this, starting with how starters and dependency management actually resolve versions.
