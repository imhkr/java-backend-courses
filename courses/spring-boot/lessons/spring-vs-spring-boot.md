# Spring vs Spring Boot

You inherit an inventory service built on the Spring Framework alone. It works, and it has worked for a long time.

Then you are asked to upgrade it. The build file pins a version for the web framework, another for the servlet API, another for the JSON library, and the server has its own version on a machine somebody else maintains. Each bump raises the same question: do these still work together?

Now picture the same service on Spring Boot, where the build file names one platform version. The libraries follow from it and the server travels with the application. The upgrade is still work, because code and behavior can change, but you no longer solve the version puzzle yourself.

The controller and the service classes look the same in both. If you only read the business code, you could not tell which project you were in.

**Spring is the framework that runs your application's objects and requests; Spring Boot is the layer that assembles, configures and launches that framework for you.**

## Same Programming Model, Different Setup

People often frame this as a choice between two frameworks. It is not. Every Spring Boot application is a Spring application. Boot depends on Spring Framework 7.1 or newer in its 4.2 line and adds no second container and no replacement annotations.

The difference is in everything around your classes.

```mermaid
flowchart TD
    A["Your controllers, services, repositories"] --> B["Spring Framework: container, MVC, transactions"]
    C["Plain Spring: you write the setup"] --> B
    D["Spring Boot: starters and auto-configuration"] --> B
    B --> E["Servlet container such as Tomcat"]
```

The diagram shows that both routes end at the same framework and the same kind of server; they differ only in who supplies the setup between your code and Spring.

To make that concrete, you will build one endpoint twice. `GET /products/{sku}` returns a product or a 404. The shared code comes first, because it does not change.

```java
package com.example.inventory;

public record Product(String sku, String name, int stock) {
}
```

```java
package com.example.inventory;

import java.util.Map;
import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class ProductService {

    private final Map<String, Product> products = Map.of(
            "KB-1", new Product("KB-1", "Keyboard", 14),
            "MS-2", new Product("MS-2", "Mouse", 0));

    public Optional<Product> findBySku(String sku) {
        return Optional.ofNullable(products.get(sku));
    }
}
```

```java
package com.example.inventory;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ProductController {

    private final ProductService products;

    public ProductController(ProductService products) {
        this.products = products;
    }

    @GetMapping("/products/{sku}")
    public ResponseEntity<Product> findOne(@PathVariable String sku) {
        return ResponseEntity.of(products.findBySku(sku));
    }
}
```

## Building It with Plain Spring

Without Boot you declare what you need and pick each version.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>inventory</artifactId>
    <version>1.0.0</version>
    <packaging>war</packaging>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-webmvc</artifactId>
            <version>7.1.0</version>
        </dependency>
        <dependency>
            <groupId>tools.jackson.core</groupId>
            <artifactId>jackson-databind</artifactId>
            <version>3.1.8</version>
        </dependency>
        <dependency>
            <groupId>jakarta.servlet</groupId>
            <artifactId>jakarta.servlet-api</artifactId>
            <version>6.1.0</version>
            <scope>provided</scope>
        </dependency>
    </dependencies>

    <build>
        <finalName>inventory</finalName>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.15.0</version>
                <configuration>
                    <parameters>true</parameters>
                </configuration>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-war-plugin</artifactId>
                <version>3.5.1</version>
            </plugin>
        </plugins>
    </build>
</project>
```

The `parameters` flag matters more than it looks. It keeps method parameter names in the compiled class, which is how Spring knows that `String sku` matches `{sku}`. Leave it out and the request fails at runtime.

Next you tell Spring to turn on MVC and where to look for components.

```java
package com.example.inventory;

import org.springframework.context.annotation.ComponentScan;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration
@EnableWebMvc
@ComponentScan("com.example.inventory")
public class WebConfig implements WebMvcConfigurer {
}
```

Finally the servlet container needs to know about Spring. This class registers the `DispatcherServlet` when the container starts the application.

```java
package com.example.inventory;

import org.springframework.web.servlet.support.AbstractAnnotationConfigDispatcherServletInitializer;

public class InventoryInitializer extends AbstractAnnotationConfigDispatcherServletInitializer {

    @Override
    protected Class<?>[] getRootConfigClasses() {
        return null;
    }

    @Override
    protected Class<?>[] getServletConfigClasses() {
        return new Class<?>[] { WebConfig.class };
    }

    @Override
    protected String[] getServletMappings() {
        return new String[] { "/" };
    }
}
```

There is no `main` method. You build a WAR with `mvn package`, copy `target/inventory.war` into the `webapps` folder of a Tomcat 11 installation that you set up separately, and call the endpoint under the `/inventory` context path. The server's port, thread pool and logging are configured in Tomcat's own files.

None of this is difficult once. It adds up when you also need a database, security and health checks, each with its own beans, and when ten services each solve it slightly differently.

```mermaid
sequenceDiagram
    participant Tomcat
    participant Init as InventoryInitializer
    participant Ctx as Spring Context
    participant DS as DispatcherServlet
    Tomcat->>Init: start application
    Init->>Ctx: load WebConfig
    Ctx->>DS: create and register at /
    Tomcat->>DS: GET /inventory/products/KB-1
    DS->>Ctx: find ProductController
    Ctx-->>DS: response body
```

This sequence shows how the servlet container starts the initializer, which loads the configuration and registers the DispatcherServlet before any request arrives.

## Building It with Spring Boot

The same endpoint on Boot needs a different build file:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>inventory</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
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

And one class replaces both `WebConfig` and `InventoryInitializer`:

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

`Product`, `ProductService` and `ProductController` are copied over without a single edit. Run `mvn package`, then `java -jar target/inventory-1.0.0.jar`, and the endpoint answers at `/products/KB-1`:

```text
{"sku":"KB-1","name":"Keyboard","stock":14}
```

## What Actually Changed

| Concern | Plain Spring | Spring Boot |
|---|---|---|
| Library versions | You choose each one | Managed by the Boot version |
| MVC setup | `@EnableWebMvc` and an initializer | Auto-configured |
| Server | Installed and run separately | Embedded in the application |
| Artifact | WAR deployed to a container | Executable jar |
| Settings | You wire property sources | `application.yml` loaded automatically |
| Health and metrics | You assemble them | Add the Actuator starter |

### Versions and compiler settings

The parent POM does two quiet jobs. It manages dependency versions, so your entries have none. It also configures the build: your `java.version` property sets the compiler release, and the `parameters` flag you added by hand is already on.

If your organization requires its own parent POM, you can import the `spring-boot-dependencies` BOM for version management instead. You then take over the plugin settings the Boot parent would have supplied.

### Configuration

In plain Spring, an `application.yml` file is just a file. Nothing reads it until you write code that does. In Boot it is loaded at startup, and its values can be overridden from environment variables and command-line arguments without rebuilding.

Boot's MVC setup also differs from `@EnableWebMvc` in an important way. `@EnableWebMvc` says that you want to take control of MVC configuration. Add it to a Boot application and Boot's MVC auto-configuration steps aside, taking its MVC defaults with it. To customize MVC in Boot, implement `WebMvcConfigurer` and leave that annotation off.

### Who owns the server

With a WAR, the server version and its settings live outside your repository. With an executable jar, they are part of it. A change to the port or the request thread limit goes through the same review as a code change, and the version you tested is the version you ship.

The cost is that every application carries its own server. Patching Tomcat means rebuilding and redeploying each service, not updating one shared installation.

### Startup and failures

A plain Spring web application starts when the container decides to start it, and errors land in the container's logs. A Boot application is a process you started. Its output is in front of you, and for a number of common mistakes, such as a busy port, Boot prints a short description with a suggested action instead of only a stack trace.

## What This Comparison Is NOT

### Boot is not faster at handling requests

Once running, both versions execute the same framework code on a similar server. Boot saves development and operations effort. Performance depends on your code, your data access and your settings.

### Boot does not remove the need to learn Spring

When a transaction does not roll back or a bean cannot be injected, the explanation is in the Spring Framework. Boot configured the pieces; their rules are unchanged.

### Boot does not take away control

Anything you did in `WebConfig` you can still do in a Boot application: declare beans, register interceptors, add converters. Auto-configuration supplies what you did not, and in many cases backs off when you provide your own version.

### Boot is not limited to executable jars

Boot applications can still be packaged as WAR files for an external container. It takes extra setup, and it is mostly chosen because an organization already operates that kind of server.

## Choosing and Moving Between Them

For a new application, start with Boot. The plain approach earns its place in narrower cases: you are writing a library that should not impose Boot on its users, you must fit into a platform that dictates the setup, or you want to learn what auto-configuration does for you by doing it once yourself.

If you are moving an existing Spring service to Boot, do it in steps you can verify:

- Upgrade to a Spring and Java baseline that the target Boot version supports, including `jakarta.*` packages.
- Switch dependency management to Boot and remove explicit versions it covers.
- Add the main class and replace container-specific setup.
- Delete hand-written configuration one area at a time, checking behavior after each.

The last step is where surprises hide. A custom JSON converter or view setting may have been doing something nobody wrote down. Keep tests around the HTTP responses before you start, so you can tell a harmless cleanup from a changed contract.

In day-to-day work the line is simple to apply. Questions about how objects are wired, how requests are mapped or how transactions behave are Spring questions. Questions about which jar to add, which property to set or why something was configured at startup are Boot questions. Knowing which kind you have tells you which documentation to open. Next, you will create a Boot project from nothing and take it to a tested, runnable jar.

```mermaid
stateDiagram-v2
    [*] --> Baseline
    Baseline --> UpgradedSpring: Spring and Java baseline supported
    UpgradedSpring --> BootDependencies: Boot parent manages versions
    BootDependencies --> MainClass: add main class
    MainClass --> RemoveSetup: delete hand-written config
    RemoveSetup --> Verified: tests pass after each step
    Verified --> [*]
```

This state diagram lays out the stepwise migration path from a plain Spring service to Spring Boot, with a check after each change.
