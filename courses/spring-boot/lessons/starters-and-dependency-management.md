# Starters and Dependency Management

A plain Spring project can make a small upgrade feel like a compatibility investigation. You update one library, then find that a transitive dependency changed a version another library relies on. The application may compile and still fail at startup with a `NoSuchMethodError`.

In a Spring Boot project, you describe a capability instead of listing every jar. For a web application, you add `spring-boot-starter-webmvc` and let Boot’s dependency management select versions for the starter and its managed dependencies.

That does not mean every possible combination has been tested, or that upgrades can never break an application. It means Boot supplies a coordinated baseline so you do not have to choose every version yourself.

You still need to know which dependency added a library and where its version came from. Those two questions make most dependency problems much easier to diagnose.

**A starter is a dependency that groups libraries for a capability, while Boot’s dependency management supplies versions for managed artifacts.**

## The Problem: Managing Dependencies by Hand

Build tools resolve transitive dependencies: a library you declare can bring in other libraries that your application did not name directly. If two dependencies require different versions of a transitive library, Maven or Gradle resolves the conflict according to its rules. The chosen version might not be the one either library’s authors tested with.

Spring applications have several related components to keep compatible: Spring Framework modules, a web server, JSON support, and logging libraries, among others. Without dependency management, you must select versions for these yourself and maintain them as the application changes.

Boot reduces that work, but it does not remove dependency resolution. A library can still bring in a conflicting dependency, and you can still override a managed version. The useful distinction is that Boot provides a coherent default set, while your build tool still resolves the actual classpath.

## Starters: Declare What the Application Needs

A starter is a convenient dependency entry point. A published starter is commonly a small POM whose main job is to depend on other artifacts. Adding it gives the build tool those dependencies transitively.

```mermaid
flowchart TD
  A["spring-boot-starter-webmvc"] --> B["Spring MVC"]
  A --> C["Embedded web server"]
  A --> D["JSON support"]
```

This diagram shows the kinds of dependencies a web starter brings into the project; the actual dependency tree contains more detail.

For a Boot 4.2 application, use the starter names that match the capability:

- `spring-boot-starter-webmvc` for a Spring MVC application. Do not copy the older `spring-boot-starter-web` name from tutorials for earlier Boot versions.
- `spring-boot-starter-data-jpa` for Spring Data JPA and Hibernate ORM.
- `spring-boot-starter-webmvc-test` for MVC-related testing.
- `spring-boot-starter-data-jpa-test` for JPA-related testing.

Test dependencies belong in the test scope. Add `spring-boot-starter-data-jpa` only when the application uses JPA, and configure a database connection and driver as appropriate; adding the starter alone does not provide a database.

To inspect what was added, run `mvn dependency:tree`. It shows direct and transitive dependencies and helps answer questions such as “which library brought this logging bridge into the build?”

## Dependency Management: Let Boot Choose the Baseline

Spring Boot publishes a Bill of Materials (BOM), `spring-boot-dependencies`, that lists managed dependency versions. Maven can use it through the Boot parent or by importing it into `dependencyManagement`. A managed version is applied when your project declares that dependency without a version. The BOM does not add the dependency itself: you still need to declare a starter or library you want to use.

```mermaid
sequenceDiagram
  participant Dev as Developer
  participant Maven as Maven
  participant BOM as Boot BOM
  Dev->>Maven: Declares starter without a version
  Maven->>BOM: Reads managed versions
  BOM-->>Maven: Supplies version information
  Maven-->>Dev: Resolves the dependency graph
```

Maven uses the effective project model, including imported dependency management, when it resolves the dependency graph. This diagram simplifies that process; it does not mean the BOM downloads dependencies on its own.

### Choose a Parent or Import the BOM

For a standalone Maven application, inheriting from `spring-boot-starter-parent` is usually the simplest option. It provides Boot’s dependency management and useful Maven plugin defaults. If your organization requires another parent POM, you can import `spring-boot-dependencies` instead. That supplies dependency management without changing your parent hierarchy; it does not give you all the parent’s plugin configuration.

Here is a minimal Maven project using the parent. It includes only the web starter, so it can be run without a database configuration.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.2.0</version>
    <relativePath/>
  </parent>

  <groupId>com.example</groupId>
  <artifactId>starters-demo</artifactId>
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
      <artifactId>spring-boot-starter-webmvc-test</artifactId>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>
```

There are no dependency version tags. The parent provides the managed versions. The test scope keeps the MVC test starter off the application’s runtime classpath.

If you cannot inherit from the Boot parent, put this in your POM’s `<dependencyManagement>` section:

```xml
<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-dependencies</artifactId>
      <version>4.2.0</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
  </dependencies>
</dependencyManagement>
```

After importing the BOM, declare starters in the usual way, without versions when Boot manages them. The starter declaration adds dependencies; the imported BOM supplies managed versions.

### A Small Application

With the web starter on the classpath, a minimal application can expose an endpoint. This example shows the application entry point; the controller is a separate source file in the same package.

```java
package com.example.starters;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class StartersApplication {

    public static void main(String[] args) {
        SpringApplication.run(StartersApplication.class, args);
    }
}
```

```java
package com.example.starters;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PingController {

    @GetMapping("/ping")
    public String ping() {
        return "pong";
    }
}
```

Run the application and call `GET /ping` to receive `pong`. The starter supplies the relevant libraries; Spring Boot’s auto-configuration uses the classpath and application settings to configure the web application. Auto-configuration is a separate mechanism, covered in the next lesson.

## Production Concerns and Pitfalls

Use the managed versions as your default, but do not assume dependency management prevents every conflict. When the resolved graph is unexpected, inspect it before changing versions.

- **An explicit version bypasses the managed default.** Only add one when you have a specific reason and have checked compatibility. A version that fixes one issue can introduce another.
- **A starter does not explain every transitive dependency.** Use `mvn dependency:tree` to find the path that brought in an artifact, then decide whether to keep it or exclude it.
- **Watch logging dependencies and bridges.** A library can introduce a logging implementation or bridge that conflicts with the application’s logging setup. Check the resolved tree instead of adding another logging dependency to silence a symptom.
- **Keep test libraries in test scope.** Without `<scope>test</scope>`, test dependencies are available on the runtime classpath and can be included where they are not needed.
- **Do not mix build snippets from different Boot generations.** Starter names and dependency sets change. Check that a tutorial matches the Boot version used by the project.

The same broad ideas apply to Gradle: declare the dependencies the application needs and use Boot’s dependency management through the supported Gradle setup. The Maven snippets here are not a reason to copy Maven configuration into a Gradle build.

## What Starters Are NOT

### A Starter Is Not the BOM

The starter describes dependencies to add. The BOM describes versions to use for managed dependencies. They work together, but one does not replace the other. If a library is missing, check the declared dependencies; if its version is unexpected, check dependency management, explicit versions, and the resolved graph.

### A Starter Is Not Auto-Configuration

A starter makes libraries available on the classpath. It does not itself create Spring beans or configure the application. Boot auto-configuration is the separate process that can use the classpath and other conditions to configure beans.

```mermaid
flowchart LR
  S["Starter adds libraries to the classpath"] --> A["Auto-configuration evaluates conditions"]
  A --> B["Matching configuration can provide beans"]
```

The diagram shows the distinction: adding a starter supplies classes, while auto-configuration decides whether matching configuration applies.

### A Starter Name Is Not a Technical Guarantee

The `spring-boot-starter-` naming pattern is used for official Boot starters, but the prefix is not a Java or Maven rule that makes a dependency official. Third-party projects often use names such as `acme-spring-boot-starter` to make ownership clear. Check the publisher and documentation rather than judging a library by its artifact name alone.

## Putting It All Together

Start by declaring capabilities, not individual transitive libraries: use `spring-boot-starter-webmvc` for MVC, and add `spring-boot-starter-data-jpa` when the application needs JPA and has a database configured. Use the Boot parent for a straightforward Maven project, or import the BOM when your project must retain another parent. Keep test starters in test scope.

When a dependency behaves unexpectedly, follow the chain: identify which declaration brought it in, inspect the resolved dependency tree, and check whether a version override changed Boot’s managed default. That gives you a concrete place to investigate without treating the starter, the BOM, and auto-configuration as the same thing.
