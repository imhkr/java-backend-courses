# Creating Your First Boot Application

You have an empty folder and a request from your team: a small task board API, something people can call by this afternoon.

Setting up by hand means writing a build file from memory, creating the source tree, adding a main class and hoping the test setup is right. A single typo in an artifact id sends you searching before you have written any behavior.

With a generated project, you fill in a form, download an archive and run one command. The application starts, a test passes, and your first change is already about tasks rather than setup.

This lesson walks that path end to end: generate, read what you got, add a feature, test it, run it, package it, and fix the mistakes you are likely to hit.

**A new Spring Boot application is a build file, a main class and a configuration file, and Spring Initializr creates all three so you can start with working code.**

## Generating the Project

You need a JDK and nothing else installed to get going. Boot 4.2 requires Java 17 or newer; this course uses Java 25. Check yours first:

```bash
java -version
```

Spring Initializr is a web tool at `start.spring.io`. Most IDEs offer the same options in their new-project dialog. Choose these values:

| Field | Value |
|---|---|
| Project | Maven |
| Language | Java |
| Spring Boot | 4.2.0 |
| Group / Artifact | `com.example` / `taskboard` |
| Package name | `com.example.taskboard` |
| Packaging | Jar |
| Java | 25 |
| Configuration | YAML |
| Dependencies | Spring Web |

Look closely at the Project, Java and Configuration fields, because their preselected values are Gradle, 17 and Properties. Pick the newest release of the 4.2 line if a later patch is offered, and avoid entries marked SNAPSHOT.

If you prefer the terminal, the same service accepts a plain HTTP request:

```bash
curl https://start.spring.io/starter.zip \
  -d type=maven-project \
  -d javaVersion=25 \
  -d configurationFileFormat=yaml \
  -d dependencies=web \
  -d artifactId=taskboard \
  -d name=taskboard \
  -d packageName=com.example.taskboard \
  -d baseDir=taskboard \
  -o taskboard.zip
unzip taskboard.zip
cd taskboard
```

The `type` parameter matters here: without it the service generates a Gradle project.

```mermaid
flowchart LR
    A["Choose options"] --> B["Download and unzip"]
    B --> C["Open in IDE"]
    C --> D["Run and test"]
    D --> E["Package a jar"]
```

The diagram is the whole journey of this lesson, and only the first two steps happen once per project.

## Reading What You Got

The parts that matter look like this:

```text
taskboard/
├── mvnw
├── mvnw.cmd
├── pom.xml
└── src/
    ├── main/
    │   ├── java/com/example/taskboard/TaskboardApplication.java
    │   └── resources/
    └── test/
        └── java/com/example/taskboard/TaskboardApplicationTests.java
```

`mvnw` and `mvnw.cmd` are the Maven Wrapper scripts for Unix-like systems and Windows. They download and use the Maven version the project asks for, so you and your CI server build the same way without a separate Maven install.

The `resources` folder holds your configuration file, along with `static` and `templates` folders that a JSON API can ignore.

### The build file

Trimmed of empty metadata elements, `pom.xml` looks like this:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>taskboard</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <name>taskboard</name>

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

Choosing "Spring Web" gave you two starters. In Boot 4, many technologies come with a matching test starter. `spring-boot-starter-webmvc-test` brings the web testing support plus JUnit, AssertJ and Mockito, and `test` scope keeps all of it out of the application you ship. Older tutorials use `spring-boot-starter-web`, which is deprecated in favor of `spring-boot-starter-webmvc`.

The `spring-boot-maven-plugin` is what lets you run the application from Maven and build an executable jar.

### The main class and its test

`TaskboardApplication` is a class annotated with `@SpringBootApplication` whose `main` method calls `SpringApplication.run`. Keep it in `com.example.taskboard`, above your other classes, because component scanning starts from its package.

The generated test is short:

```java
package com.example.taskboard;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest
class TaskboardApplicationTests {

    @Test
    void contextLoads() {
    }
}
```

An empty test body looks pointless, but `@SpringBootTest` starts the whole application context. The test fails if any bean cannot be created or configuration is broken.

### The first run

Before changing anything, prove the starting point works:

```bash
./mvnw spring-boot:run
```

On Windows use `mvnw.cmd spring-boot:run`. The first build takes longer because dependencies are downloaded. You should see the Spring banner, log lines, and near the end a line saying that `TaskboardApplication` started, with the time it took. The process stays running; stop it with `Ctrl+C`.

## Adding Your First Feature

The task board needs to list tasks and add one. Start with the data. Records fit well here because a task is a value with a few fields.

```java
package com.example.taskboard;

public record Task(long id, String title, boolean done) {
}
```

The service owns the tasks. They live in memory for now, so they disappear on restart.

```java
package com.example.taskboard;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;

import org.springframework.stereotype.Service;

@Service
public class TaskService {

    private final List<Task> tasks = new CopyOnWriteArrayList<>();
    private final AtomicLong ids = new AtomicLong();

    public TaskService() {
        add("Read the startup log");
    }

    public List<Task> findAll() {
        return List.copyOf(tasks);
    }

    public Task add(String title) {
        Task task = new Task(ids.incrementAndGet(), title, false);
        tasks.add(task);
        return task;
    }
}
```

The thread-safe types are deliberate. Spring creates one `TaskService` and shares it between all requests, so its fields can be used by several threads at once.

Now expose it over HTTP:

```java
package com.example.taskboard;

import java.util.List;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/tasks")
public class TaskController {

    private final TaskService tasks;

    public TaskController(TaskService tasks) {
        this.tasks = tasks;
    }

    @GetMapping
    public List<Task> list() {
        return tasks.findAll();
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public Task create(@RequestBody NewTask request) {
        return tasks.add(request.title());
    }

    public record NewTask(String title) {
    }
}
```

This accepts a missing or blank title. Input validation has its own lesson later; for now, notice that the request type `NewTask` is separate from `Task`, so a caller cannot choose the id.

Give the application a name in `src/main/resources`. This course calls the file `application.yml`; if the generated file ends in `.yaml`, either extension works.

```yaml
spring:
  application:
    name: taskboard
server:
  port: 8080
```

```mermaid
classDiagram
    class TaskController {
        +list() List~Task~
        +create(NewTask) Task
    }
    class TaskService {
        +findAll() List~Task~
        +add(String) Task
    }
    class Task {
        +long id
        +String title
        +boolean done
    }
    TaskController --> TaskService
    TaskService --> Task
```

The controller depends on the service, which creates and stores the Task records that the controller returns.

## Running, Testing and Packaging

Start the application again and call it from a second terminal:

```bash
curl http://localhost:8080/tasks

curl -X POST http://localhost:8080/tasks \
  -H "Content-Type: application/json" \
  -d '{"title":"Write a test"}'
```

The first call returns:

```text
[{"id":1,"title":"Read the startup log","done":false}]
```

Java code changes need a restart to take effect. Your IDE's run button on `main` works as well as the Maven goal, and it makes debugging easier.

### A test that checks behavior

Manual calls are fine once. A test checks the same thing on every build. `MockMvcTester` sends requests through Spring MVC without opening a network port.

```java
package com.example.taskboard;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

@SpringBootTest
@AutoConfigureMockMvc
class TaskControllerTests {

    @Test
    void listsTheStarterTask(@Autowired MockMvcTester mvc) {
        assertThat(mvc.get().uri("/tasks"))
                .hasStatusOk()
                .bodyJson()
                .extractingPath("$[0].title")
                .isEqualTo("Read the startup log");
    }
}
```

Run it with the rest of the tests:

```bash
./mvnw test
```

### An executable jar

When the tests pass, build the artifact you would deploy:

```bash
./mvnw package
java -jar target/taskboard-0.0.1-SNAPSHOT.jar
```

The Boot plugin repackages the ordinary jar so that it contains your classes, the dependency jars and the code needed to launch them. The smaller original is kept beside it with a `.jar.original` suffix. You can pass settings at launch without rebuilding:

```bash
java -jar target/taskboard-0.0.1-SNAPSHOT.jar --server.port=9090
```

## When It Does Not Start

Read the log from the first error downward. These are common first-day problems.

### The port is already in use

Boot reports `Web server failed to start. Port 8080 was already in use.` Usually an earlier run is still alive. Stop it, or choose another port. With the Maven goal, pass the argument like this:

```bash
./mvnw spring-boot:run -Dspring-boot.run.arguments=--server.port=9090
```

### Your endpoint returns 404

The application starts, but `/tasks` is not found. Check the controller's package. A class in `com.example.web` is not under `com.example.taskboard`, so scanning never sees it. Also check that the class has `@RestController` and that the path is spelled as you call it.

### A database error you did not expect

If you add a data starter before configuring a database, startup can fail with a message beginning `Failed to configure a DataSource`. Boot found database support on the classpath and tried to set it up. Either provide the connection settings or remove the dependency until you need it.

### The build rejects your Java version

A compiler message about an unsupported release means Maven is running on an older JDK than `java.version` asks for. Run `./mvnw -version` to see which JDK Maven uses, which may differ from the one your IDE uses, and set `JAVA_HOME` accordingly.

```mermaid
flowchart TD
    A["Read the first error in the log"] --> B["Port already in use?"]
    B -->|"Yes"| C["Stop the old run or change the port"]
    B -->|"No"| D["Endpoint returns 404?"]
    D -->|"Yes"| E["Check the controller package and annotations"]
    D -->|"No"| F["DataSource or Java version error?"]
    F -->|"Yes"| G["Configure the database or set JAVA_HOME"]
```

Following the first error in the log through these checks leads to the most common fix for each startup failure.

## Putting It All Together

Your working loop is now short. Change the code, run the tests, start the application, call the endpoint. When you are ready to hand it to someone else, package the jar.

Commit the wrapper scripts and the `.mvn` folder along with the source, and leave `target` out of version control. A teammate can then clone the repository and run `./mvnw spring-boot:run` with only a JDK installed.

When you need a new capability, add its starter to `pom.xml` and its test starter where there is one, then run the tests before writing any code against it. A failure at that point is easy to trace to the dependency you added. Initializr can also preview a `pom.xml` for a different selection, which is a convenient way to look up the right artifact ids.

Resist reorganizing the project on day one. A flat package with a controller, a service and a record is easy to read. Split it by feature, such as `tasks` and `users`, when a second feature arrives. The next chapter opens up the pieces you have just used without looking inside, beginning with what a starter really contains.
